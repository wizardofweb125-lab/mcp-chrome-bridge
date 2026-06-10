const GROUP_NAME = "Agent";
const GROUP_COLOR = "purple";
const NATIVE_HOST = "com.opencode.chrome_bridge";

let port = null;
let agentGroupId = null;
let attachedTargets = new Set();

function connectNative() {
  port = chrome.runtime.connectNative(NATIVE_HOST);

  port.onMessage.addListener(async (msg) => {
    if (msg.type === "ping") return;
    if (msg.type === "command") {
      const result = await handleCommand(msg.command, msg.params);
      port.postMessage({ type: "result", id: msg.id, result });
    }
  });

  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError;
    console.log("[bridge] Native host disconnected:", err?.message || "unknown");
    port = null;
    setTimeout(connectNative, 3000);
  });

  console.log("[bridge] Connected to native host");
}

connectNative();
chrome.runtime.onStartup.addListener(connectNative);

async function ensureAgentGroup(tabId) {
  if (agentGroupId) {
    try {
      await chrome.tabGroups.get(agentGroupId);
      await chrome.tabs.group({ tabIds: [tabId], groupId: agentGroupId });
      return;
    } catch {
      agentGroupId = null;
    }
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId] });
  await chrome.tabGroups.update(groupId, { title: GROUP_NAME, color: GROUP_COLOR });
  agentGroupId = groupId;
}

async function attachDebugger(tabId) {
  if (attachedTargets.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    attachedTargets.add(tabId);
  } catch (e) {
    if (!e.message.includes("Already attached")) throw e;
    attachedTargets.add(tabId);
  }
}

async function detachDebugger(tabId) {
  if (!attachedTargets.has(tabId)) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
  attachedTargets.delete(tabId);
}

async function sendCDP(tabId, method, params = {}) {
  await attachDebugger(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function waitForNavigation(tabId, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.webNavigation.onCompleted.removeListener(listener);
      reject(new Error("Navigation timeout"));
    }, timeout);
    const listener = (details) => {
      if (details.tabId === tabId && details.frameId === 0) {
        clearTimeout(timer);
        chrome.webNavigation.onCompleted.removeListener(listener);
        resolve();
      }
    };
    chrome.webNavigation.onCompleted.addListener(listener);
  });
}

async function cmdFileUpload(params) {
  const { tabId, selector, filePath } = params;
  if (!tabId || !selector || !filePath) return { error: "tabId, selector, and filePath required" };
  await sendCDP(tabId, "DOM.enable");
  const doc = await sendCDP(tabId, "DOM.getDocument");
  const node = await sendCDP(tabId, "DOM.querySelector", {
    nodeId: doc.root.nodeId,
    selector,
  });
  if (!node || !node.nodeId) return { error: `Element not found: ${selector}` };
  await sendCDP(tabId, "DOM.setFileInputFiles", {
    files: [filePath],
    nodeId: node.nodeId,
  });
  await sendCDP(tabId, "Runtime.evaluate", {
    expression: `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el) {
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`,
    returnByValue: true,
  });
  return { success: true, filePath };
}

// Console & Network log storage per tab
const consoleLogs = new Map();
const networkLogs = new Map();

async function enableConsoleAndNetwork(tabId) {
  await attachDebugger(tabId);
  try {
    await chrome.debugger.sendCommand({ tabId }, "Console.enable");
    await chrome.debugger.sendCommand({ tabId }, "Network.enable");
  } catch {}
  if (!consoleLogs.has(tabId)) consoleLogs.set(tabId, []);
  if (!networkLogs.has(tabId)) networkLogs.set(tabId, []);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (method === "Console.messageAdded" && consoleLogs.has(tabId)) {
    const log = consoleLogs.get(tabId);
    log.push({ level: params.message.level, text: params.message.text, url: params.message.url });
    if (log.length > 200) log.shift();
  }
  if (method === "Network.responseReceived" && networkLogs.has(tabId)) {
    const log = networkLogs.get(tabId);
    const r = params.response;
    log.push({ url: r.url, status: r.status, type: params.type, mimeType: r.mimeType });
    if (log.length > 200) log.shift();
  }
});

async function handleCommand(command, params) {
  try {
    switch (command) {
      case "tabs_context": return await cmdTabsContext();
      case "tabs_create": return await cmdTabsCreate(params);
      case "tabs_close": return await cmdTabsClose(params);
      case "navigate": return await cmdNavigate(params);
      case "read_page": return await cmdReadPage(params);
      case "get_page_text": return await cmdGetPageText(params);
      case "click": return await cmdClick(params);
      case "form_input": return await cmdFormInput(params);
      case "javascript": return await cmdJavascript(params);
      case "find": return await cmdFind(params);
      case "screenshot": return await cmdScreenshot(params);
      case "screenshot_area": return await cmdScreenshotArea(params);
      case "console_logs": return await cmdConsoleLogs(params);
      case "network_logs": return await cmdNetworkLogs(params);
      case "file_upload": return await cmdFileUpload(params);
      case "gif_start": return await cmdGifStart(params);
      case "gif_capture": return await cmdGifCapture(params);
      case "gif_stop": return await cmdGifStop(params);
      default: return { error: `Unknown command: ${command}` };
    }
  } catch (e) {
    return { error: e.message };
  }
}

async function cmdTabsContext() {
  if (!agentGroupId) {
    return { tabs: [] };
  }
  const allTabs = await chrome.tabs.query({});
  const agentTabs = [];
  for (const t of allTabs) {
    if (t.groupId === agentGroupId) {
      agentTabs.push({ id: t.id, url: t.url, title: t.title, active: t.active });
    }
  }
  return { groupId: agentGroupId, tabs: agentTabs };
}

async function cmdTabsCreate(params) {
  const tab = await chrome.tabs.create({
    url: params.url || "about:blank",
    active: false,
  });
  await ensureAgentGroup(tab.id);
  return { tabId: tab.id, url: tab.url };
}

async function cmdTabsClose(params) {
  if (params.tabId) {
    detachDebugger(params.tabId);
    await chrome.tabs.remove(params.tabId);
  }
  return { success: true };
}

async function cmdNavigate(params) {
  const { tabId, url } = params;
  if (!tabId || !url) return { error: "tabId and url required" };
  await enableConsoleAndNetwork(tabId);
  const navPromise = waitForNavigation(tabId);
  await chrome.tabs.update(tabId, { url });
  await navPromise;
  const tab = await chrome.tabs.get(tabId);
  return { tabId, url: tab.url, title: tab.title };
}

async function cmdReadPage(params) {
  const { tabId } = params;
  if (!tabId) return { error: "tabId required" };
  const result = await sendCDP(tabId, "Runtime.evaluate", {
    expression: `(() => {
      function getVisibleText(el) {
        if (!el) return '';
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return '';
        let text = '';
        for (const child of el.childNodes) {
          if (child.nodeType === 3) text += child.textContent;
          else if (child.nodeType === 1) text += getVisibleText(child);
        }
        return text;
      }
      return getVisibleText(document.body).replace(/\\s+/g, ' ').trim().slice(0, 50000);
    })()`,
    returnByValue: true,
  });
  const tab = await chrome.tabs.get(tabId);
  return { tabId, url: tab.url, title: tab.title, text: result.result?.value || "" };
}

async function cmdGetPageText(params) {
  return cmdReadPage(params);
}

async function cmdClick(params) {
  const { tabId, selector } = params;
  if (!tabId || !selector) return { error: "tabId and selector required" };
  const result = await sendCDP(tabId, "Runtime.evaluate", {
    expression: `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { error: 'Element not found: ${selector}' };
      el.scrollIntoView({ block: 'center' });
      el.click();
      return { success: true, tag: el.tagName, text: el.textContent?.slice(0, 100) };
    })()`,
    returnByValue: true,
  });
  return result.result?.value || { error: "Click failed" };
}

async function cmdFormInput(params) {
  const { tabId, selector, value } = params;
  if (!tabId || !selector) return { error: "tabId, selector required" };
  const result = await sendCDP(tabId, "Runtime.evaluate", {
    expression: `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { error: 'Element not found: ${selector}' };
      el.scrollIntoView({ block: 'center' });
      el.focus();
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value')?.set
        || Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      if (nativeInputValueSetter) {
        nativeInputValueSetter.call(el, ${JSON.stringify(value || "")});
      } else {
        el.value = ${JSON.stringify(value || "")};
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { success: true, tag: el.tagName };
    })()`,
    returnByValue: true,
  });
  return result.result?.value || { error: "Form input failed" };
}

async function cmdJavascript(params) {
  const { tabId, expression } = params;
  if (!tabId || !expression) return { error: "tabId and expression required" };
  const result = await sendCDP(tabId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    return { error: result.exceptionDetails.text || "JS execution error" };
  }
  return { value: result.result?.value, type: result.result?.type };
}

async function cmdFind(params) {
  const { tabId, selector, text } = params;
  if (!tabId) return { error: "tabId required" };
  let expr;
  if (selector) {
    expr = `(() => {
      const els = document.querySelectorAll(${JSON.stringify(selector)});
      return Array.from(els).slice(0, 20).map((el, i) => ({
        index: i, tag: el.tagName, text: el.textContent?.slice(0, 200),
        id: el.id || undefined, class: el.className || undefined
      }));
    })()`;
  } else if (text) {
    expr = `(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const results = [];
      let node;
      while ((node = walker.nextNode()) && results.length < 20) {
        if (node.textContent.includes(${JSON.stringify(text)})) {
          const el = node.parentElement;
          results.push({ tag: el.tagName, text: node.textContent.slice(0, 200),
            selector: el.id ? '#'+el.id : el.tagName.toLowerCase() });
        }
      }
      return results;
    })()`;
  } else {
    return { error: "selector or text required" };
  }
  const result = await sendCDP(tabId, "Runtime.evaluate", {
    expression: expr,
    returnByValue: true,
  });
  return { elements: result.result?.value || [] };
}

async function cmdScreenshot(params) {
  const { tabId } = params;
  if (!tabId) return { error: "tabId required" };
  const result = await sendCDP(tabId, "Page.captureScreenshot", {
    format: "png",
    quality: 80,
  });
  return { data: result.data, format: "png", encoding: "base64" };
}

async function cmdScreenshotArea(params) {
  const { tabId, x, y, width, height } = params;
  if (!tabId) return { error: "tabId required" };
  const clip = { x: x || 0, y: y || 0, width: width || 800, height: height || 600, scale: 1 };
  const result = await sendCDP(tabId, "Page.captureScreenshot", {
    format: "png",
    quality: 80,
    clip,
  });
  return { data: result.data, format: "png", encoding: "base64" };
}

// Console & Network log commands
async function cmdConsoleLogs(params) {
  const { tabId, pattern } = params;
  if (!tabId) return { error: "tabId required" };
  await enableConsoleAndNetwork(tabId);
  let logs = consoleLogs.get(tabId) || [];
  if (pattern) {
    const re = new RegExp(pattern, "i");
    logs = logs.filter((l) => re.test(l.text));
  }
  return { logs: logs.slice(-50) };
}

async function cmdNetworkLogs(params) {
  const { tabId, pattern } = params;
  if (!tabId) return { error: "tabId required" };
  await enableConsoleAndNetwork(tabId);
  let logs = networkLogs.get(tabId) || [];
  if (pattern) {
    const re = new RegExp(pattern, "i");
    logs = logs.filter((l) => re.test(l.url));
  }
  return { requests: logs.slice(-50) };
}

// GIF recording
const gifSessions = new Map();

async function cmdGifStart(params) {
  const { tabId, interval } = params;
  if (!tabId) return { error: "tabId required" };
  gifSessions.set(tabId, { frames: [], interval: interval || 500, active: true });
  captureGifFrame(tabId);
  return { success: true, message: "GIF recording started" };
}

async function captureGifFrame(tabId) {
  const session = gifSessions.get(tabId);
  if (!session || !session.active) return;
  try {
    const result = await sendCDP(tabId, "Page.captureScreenshot", { format: "png", quality: 60 });
    session.frames.push(result.data);
  } catch {}
  if (session.active) {
    setTimeout(() => captureGifFrame(tabId), session.interval);
  }
}

async function cmdGifCapture(params) {
  const { tabId } = params;
  if (!tabId) return { error: "tabId required" };
  const session = gifSessions.get(tabId);
  if (!session) return { error: "No GIF session active for this tab" };
  try {
    const result = await sendCDP(tabId, "Page.captureScreenshot", { format: "png", quality: 60 });
    session.frames.push(result.data);
  } catch {}
  return { frameCount: session.frames.length };
}

async function cmdGifStop(params) {
  const { tabId } = params;
  if (!tabId) return { error: "tabId required" };
  const session = gifSessions.get(tabId);
  if (!session) return { error: "No GIF session active for this tab" };
  session.active = false;
  const frames = session.frames;
  gifSessions.delete(tabId);
  return { frames, frameCount: frames.length };
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) {
    attachedTargets.delete(source.tabId);
    consoleLogs.delete(source.tabId);
    networkLogs.delete(source.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTargets.delete(tabId);
  consoleLogs.delete(tabId);
  networkLogs.delete(tabId);
  gifSessions.delete(tabId);
});
