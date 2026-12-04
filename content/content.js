(() => {
  if (window.__iranRtlLoaded) return;
  window.__iranRtlLoaded = true;

  let isEnabled = false;
  let glassEffectEnabled = true;
  let currentShortcut = {
    key: "KeyR",
    display: "Alt + R",
    altKey: true,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false
  };

  let observer = null;
  let pendingNodes = new Set();
  let mutationRaf = null;
  let toastTimer = null;

  let activeGlassTargets = [];
  let glassCleanupTimer = null;
  let glassStartRaf = null;

  const BLOCK_TAGS = new Set([
    "P", "H1", "H2", "H3", "H4", "H5", "H6",
    "LI", "BLOCKQUOTE", "FIGCAPTION", "DT", "DD",
    "TD", "TH", "CAPTION", "LABEL", "SUMMARY", "TEXTAREA"
  ]);

  const CONTAINER_TEXT_TAGS = new Set([
    "DIV", "SPAN", "SECTION", "ARTICLE", "MAIN", "ASIDE"
  ]);

  const SKIP_TAGS = new Set([
    "PRE", "CODE", "KBD", "SAMP", "VAR",
    "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "CANVAS",
    "MATH", "VIDEO", "AUDIO", "IFRAME", "IMG", "BUTTON",
    "SELECT", "OPTION"
  ]);

  const INPUT_TEXT_TYPES = new Set([
    "text", "search", "email", "url", "tel", ""
  ]);

  const SKIP_ANCESTOR_SELECTOR =
    "pre, code, kbd, samp, svg, nav, [role='navigation'], [role='menubar'], [role='menu'], .CodeMirror, .monaco-editor, .ace_editor, [data-iran-rtl-ignore]";

  const GLASS_CLASSES = [
    "iran-rtl-glass-rtl",
    "iran-rtl-glass-ltr",
    "iran-rtl-glass-pos"
  ];

  function safeSendMessage(msg) {
    try {
      if (!chrome.runtime || !chrome.runtime.id) return;
      chrome.runtime.sendMessage(msg, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Ignore invalidated extension context
    }
  }

  // Load saved user preferences
  try {
    if (chrome.runtime && chrome.runtime.id && chrome.storage && chrome.storage.sync) {
      chrome.storage.sync.get(["glassEffect", "shortcut"], (res) => {
        if (chrome.runtime.lastError || !res) return;
        if (typeof res.glassEffect === "boolean") {
          glassEffectEnabled = res.glassEffect;
        }
        if (res.shortcut) {
          currentShortcut = res.shortcut;
        }
      });

      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "sync") return;
        if (changes.glassEffect && typeof changes.glassEffect.newValue === "boolean") {
          glassEffectEnabled = changes.glassEffect.newValue;
          if (!glassEffectEnabled) {
            clearActiveGlassEffects();
          }
        }
        if (changes.shortcut && changes.shortcut.newValue) {
          currentShortcut = changes.shortcut.newValue;
        }
      });
    }
  } catch {
    // Ignore storage access errors
  }

  function isNodeRejected(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return true;
    if (el.id === "iran-rtl-toast") return true;
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.hasAttribute("data-iran-rtl-ignore")) return true;
    const role = el.getAttribute("role");
    if (role === "navigation" || role === "menubar" || role === "menu") return true;
    if (el.tagName === "NAV") return true;
    if (
      el.classList.contains("CodeMirror") ||
      el.classList.contains("monaco-editor") ||
      el.classList.contains("ace_editor")
    ) {
      return true;
    }
    return false;
  }

  function hasDirectText(el) {
    const children = el.childNodes;
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      if (node.nodeType === Node.TEXT_NODE && node.nodeValue.trim().length > 0) {
        return true;
      }
    }
    return false;
  }

  function isCandidateTag(el) {
    const tag = el.tagName;

    if (tag === "INPUT") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      return INPUT_TEXT_TYPES.has(type);
    }

    if (tag === "TEXTAREA" || el.isContentEditable) {
      return true;
    }

    if (BLOCK_TAGS.has(tag)) {
      return el.textContent.trim().length > 0;
    }

    if (CONTAINER_TEXT_TAGS.has(tag)) {
      return hasDirectText(el);
    }

    return false;
  }

  function isLayoutContainer(style) {
    const disp = style.display || "";
    return (
      disp.includes("flex") ||
      disp.includes("grid") ||
      disp === "table" ||
      disp === "inline-table"
    );
  }

  function isInViewport(rect, vw, vh) {
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom >= 0 &&
      rect.top <= vh &&
      rect.right >= 0 &&
      rect.left <= vw
    );
  }

  function isPromotableBlockContainer(el, vw, vh) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = el.tagName;
    if (tag === "BODY" || tag === "HTML" || tag === "MAIN") return false;
    if (el.id === "app" || el.id === "root" || el.id === "__next") return false;
    if (el.getAttribute("role") === "main") return false;
    if (isNodeRejected(el)) return false;

    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden") return false;
    if (style.display === "inline") return false;

    // Never merge across horizontal flex rows or grids (e.g. multi-column card layouts)
    if (style.display.includes("grid") || style.display === "table" || style.display === "inline-table") {
      return false;
    }
    if (style.display.includes("flex") && !style.flexDirection.startsWith("column")) {
      return false;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    // Avoid promoting to giant full-screen/page wrappers
    if (rect.height > vh * 0.75) return false;

    return true;
  }

  function resolveBlockForGlass(el, style, vw, vh) {
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return null;

    let current = el;
    let currentStyle = style;

    // If element is inline (e.g., <span>), always promote to its enclosing block
    if (currentStyle.display === "inline") {
      let parent = current.parentElement;
      while (parent && parent !== document.body && parent !== document.documentElement) {
        const pStyle = window.getComputedStyle(parent);
        if (pStyle && pStyle.display !== "inline") {
          if (isPromotableBlockContainer(parent, vw, vh)) {
            current = parent;
            currentStyle = pStyle;
          }
          break;
        }
        parent = parent.parentElement;
      }
      // If still inline with no valid block parent, skip to avoid per-line fragment artifacts
      if (currentStyle.display === "inline") return null;
    }

    // Group sibling line-level blocks (<p>, <div> lines) into their enclosing content block
    // (e.g. chat message bubble, card body, list item) up to 2 levels if bounded
    for (let depth = 0; depth < 2; depth++) {
      const parent = current.parentElement;
      if (!isPromotableBlockContainer(parent, vw, vh)) break;
      current = parent;
    }

    return current;
  }

  function hasAnimatingAncestor(el, animatingSet) {
    let parent = el.parentElement;
    while (parent && parent !== document.body) {
      if (animatingSet.has(parent)) return true;
      parent = parent.parentElement;
    }
    return false;
  }

  function buildUnifiedGlassTargets(changedEntries, vw, vh) {
    const blockSet = new Set();

    for (let i = 0; i < changedEntries.length; i++) {
      const { el, style } = changedEntries[i];
      const block = resolveBlockForGlass(el, style, vw, vh);
      if (block) {
        blockSet.add(block);
      }
    }

    if (blockSet.size === 0) return [];

    const targets = [];
    for (const block of blockSet) {
      if (hasAnimatingAncestor(block, blockSet)) continue;
      const rect = block.getBoundingClientRect();
      if (!isInViewport(rect, vw, vh)) continue;
      const style = window.getComputedStyle(block);
      if (!style || style.display === "none" || style.visibility === "hidden") continue;
      targets.push({
        el: block,
        needsPos: style.position === "static"
      });
    }

    return targets;
  }

  function clearActiveGlassEffects() {
    if (glassStartRaf) {
      cancelAnimationFrame(glassStartRaf);
      glassStartRaf = null;
    }
    if (glassCleanupTimer) {
      clearTimeout(glassCleanupTimer);
      glassCleanupTimer = null;
    }
    for (let i = 0; i < activeGlassTargets.length; i++) {
      const el = activeGlassTargets[i];
      if (el && el.classList) {
        el.classList.remove(...GLASS_CLASSES);
      }
    }
    activeGlassTargets = [];
  }

  function triggerGlassSweep(targets, directionClass) {
    clearActiveGlassEffects();
    if (!glassEffectEnabled || targets.length === 0) return;

    // Schedule on next animation frame so rapid toggles restart cleanly without forced reflow
    glassStartRaf = requestAnimationFrame(() => {
      glassStartRaf = null;
      const applied = [];
      for (let i = 0; i < targets.length; i++) {
        const { el, needsPos } = targets[i];
        if (!el || !el.isConnected) continue;
        if (needsPos) {
          el.classList.add("iran-rtl-glass-pos");
        }
        el.classList.add(directionClass);
        applied.push(el);
      }
      activeGlassTargets = applied;

      if (applied.length > 0) {
        glassCleanupTimer = setTimeout(() => {
          clearActiveGlassEffects();
        }, 560);
      }
    });
  }

  function applyRTL(root = document.body, animate = true) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;

    // For subtree roots from MutationObserver, verify ancestor skip rules once
    if (root !== document.body && root.closest(SKIP_ANCESTOR_SELECTOR)) {
      return;
    }

    const candidates = [];
    if (!isNodeRejected(root) && isCandidateTag(root)) {
      candidates.push(root);
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (isNodeRejected(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    let current = walker.nextNode();
    while (current) {
      if (isCandidateTag(current)) {
        candidates.push(current);
      }
      current = walker.nextNode();
    }

    if (candidates.length === 0) return;

    // Batched READ phase: gather computed styles & viewport rects without interleaving writes
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const shouldAnimate = animate && glassEffectEnabled;

    const toApply = [];
    const changedEntries = [];

    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (el.classList.contains("iran-rtl-block")) continue;

      const style = window.getComputedStyle(el);
      if (!style) continue;
      if (style.display === "none" || style.visibility === "hidden") continue;

      const tag = el.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA" && !el.isContentEditable) {
        if (isLayoutContainer(style)) continue;
      }

      // Only target elements whose direction is actually changing (not already RTL)
      if (style.direction === "rtl") continue;

      toApply.push(el);
      if (shouldAnimate) {
        changedEntries.push({ el, style });
      }
    }

    // Batched WRITE phase
    for (let i = 0; i < toApply.length; i++) {
      toApply[i].classList.add("iran-rtl-block");
    }

    if (shouldAnimate && changedEntries.length > 0) {
      const glassTargets = buildUnifiedGlassTargets(changedEntries, vw, vh);
      if (glassTargets.length > 0) {
        triggerGlassSweep(glassTargets, "iran-rtl-glass-rtl");
      }
    }
  }

  function removeRTL(animate = true) {
    const applied = Array.from(document.querySelectorAll(".iran-rtl-block"));
    if (applied.length === 0) return;

    const shouldAnimate = animate && glassEffectEnabled;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;

    // Batched WRITE phase: remove RTL class
    for (let i = 0; i < applied.length; i++) {
      applied[i].classList.remove("iran-rtl-block");
    }

    // Verify which elements actually changed back to LTR, then unify into block targets
    if (shouldAnimate) {
      const changedEntries = [];
      for (let i = 0; i < applied.length; i++) {
        const el = applied[i];
        const style = window.getComputedStyle(el);
        if (style && style.direction !== "rtl") {
          changedEntries.push({ el, style });
        }
      }
      if (changedEntries.length > 0) {
        const glassTargets = buildUnifiedGlassTargets(changedEntries, vw, vh);
        if (glassTargets.length > 0) {
          triggerGlassSweep(glassTargets, "iran-rtl-glass-ltr");
        }
      }
    }
  }

  function processPendingMutations() {
    mutationRaf = null;
    if (!isEnabled || pendingNodes.size === 0) {
      pendingNodes.clear();
      return;
    }

    const nodes = Array.from(pendingNodes);
    pendingNodes.clear();

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.isConnected) {
        applyRTL(node, false);
      }
    }
  }

  function startObserver() {
    if (observer || !document.body) return;
    observer = new MutationObserver((mutations) => {
      if (!isEnabled) return;
      for (let i = 0; i < mutations.length; i++) {
        const added = mutations[i].addedNodes;
        for (let j = 0; j < added.length; j++) {
          const node = added[j];
          if (node.nodeType === Node.ELEMENT_NODE && node.id !== "iran-rtl-toast") {
            pendingNodes.add(node);
          }
        }
      }
      if (pendingNodes.size > 0 && !mutationRaf) {
        mutationRaf = requestAnimationFrame(processPendingMutations);
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true
    });
  }

  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (mutationRaf) {
      cancelAnimationFrame(mutationRaf);
      mutationRaf = null;
    }
    pendingNodes.clear();
  }

  function showToast(enabled) {
    let toast = document.getElementById("iran-rtl-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "iran-rtl-toast";

      const dot = document.createElement("span");
      dot.className = "iran-rtl-toast-dot";

      const textSpan = document.createElement("span");
      textSpan.className = "iran-rtl-toast-text";

      toast.appendChild(dot);
      toast.appendChild(textSpan);
      document.documentElement.appendChild(toast);
    }

    const textEl = toast.querySelector(".iran-rtl-toast-text");
    if (textEl) {
      textEl.textContent = enabled
        ? "IRAN RTL: راست‌چین فعال شد"
        : "IRAN RTL: راست‌چین غیرفعال شد";
    }

    toast.classList.toggle("iran-rtl-toast-off", !enabled);
    toast.classList.add("iran-rtl-toast-visible");

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove("iran-rtl-toast-visible");
    }, 1900);
  }

  function setEnabled(nextState, fromShortcut = false) {
    if (!document.body) return;
    isEnabled = Boolean(nextState);
    if (isEnabled) {
      applyRTL(document.body, true);
      startObserver();
    } else {
      stopObserver();
      removeRTL(true);
    }

    safeSendMessage({
      type: "IRAN_RTL_STATE_CHANGED",
      enabled: isEnabled
    });

    if (fromShortcut) {
      showToast(isEnabled);
    }
  }

  // Listen for custom keyboard shortcut on this page
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.repeat) return;
      if (!currentShortcut || !currentShortcut.key) return;

      // Avoid triggering on plain single keys while typing in an input
      const activeTag = document.activeElement ? document.activeElement.tagName : "";
      const isTyping =
        activeTag === "INPUT" ||
        activeTag === "TEXTAREA" ||
        (document.activeElement && document.activeElement.isContentEditable);

      const hasModifier =
        currentShortcut.altKey ||
        currentShortcut.ctrlKey ||
        currentShortcut.shiftKey ||
        currentShortcut.metaKey;

      if (isTyping && !hasModifier) return;

      if (
        e.code === currentShortcut.key &&
        e.altKey === Boolean(currentShortcut.altKey) &&
        e.ctrlKey === Boolean(currentShortcut.ctrlKey) &&
        e.shiftKey === Boolean(currentShortcut.shiftKey) &&
        e.metaKey === Boolean(currentShortcut.metaKey)
      ) {
        e.preventDefault();
        e.stopPropagation();
        setEnabled(!isEnabled, true);
      }
    },
    true
  );

  // Listen for messages from popup
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) return;

    if (message.type === "IRAN_RTL_GET_STATE") {
      sendResponse({ enabled: isEnabled });
      return true;
    }

    if (message.type === "IRAN_RTL_SET_STATE") {
      setEnabled(message.enabled, false);
      sendResponse({ enabled: isEnabled });
      return true;
    }

    if (message.type === "IRAN_RTL_TOGGLE") {
      setEnabled(!isEnabled, false);
      sendResponse({ enabled: isEnabled });
      return true;
    }
  });
})();
