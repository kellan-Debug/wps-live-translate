/*
 * 实时译注 · WPS 文字加载项
 *
 * 思路：
 *   1. 监听 WPS 的选区/内容事件，同时用一个很轻的轮询兜底（不同 WPS 版本事件略有差异）。
 *   2. 读取光标所在段落的英文，停顿几百毫秒后调用翻译服务。
 *   3. 把中文译文显示在停靠在窗口底部的译注面板中；可选择把译文作为灰色段落插入原文下方。
 *
 * 说明：翻译请求从本机直接发给所选服务（MyMemory 或用户配置的 OpenAI 兼容接口）。
 */
(function () {
    "use strict";

    var PREFIX = "〔译〕 ";
    var STORE_KEY = "wlt.settings.v1";
    var ENABLED_KEY = "wlt.enabled.v1";
    var OPEN_SETTINGS_KEY = "wlt.openSettings.v1";
    var MAX_TRANSLATE_CHARS = 12000;
    var DEFAULT_SETTINGS = {
        provider: "mymemory",
        apiKey: "",
        model: "deepseek-chat",
        baseUrl: "https://api.deepseek.com",
        debounceMs: 700
    };
    var SYSTEM_PROMPT = "你是一个专业、严谨的英译中翻译引擎。请把用户输入的文本翻译成准确、自然、流畅的简体中文。" +
        "忠实保留原意，符合中文表达习惯；专业术语采用通行译法，必要时可保留英文原词；保留原有的段落和换行结构。" +
        "只输出译文本身，不要解释，不要添加引号，也不要输出“译文：”之类的前缀。";

    function UserError(code, message) {
        this.name = "UserError";
        this.code = code;
        this.message = message;
        this.userFacing = true;
    }
    UserError.prototype = Object.create(Error.prototype);
    UserError.prototype.constructor = UserError;

    var state = {
        settings: null,
        enabled: true,
        lastKey: null,
        gen: 0,
        timer: null,
        controller: null,
        ctx: null,
        translation: "",
        translationKey: "",
        status: "idle",
        errorCode: "",
        errorMessage: "",
        inserting: false,
        suppressUntil: 0,
        settingsOpen: false,
        testSeq: 0,
        testCtl: null
    };

    var cache = new Map();
    var els = {};
    var toastTimer = null;
    var lastNoAppLog = 0;
    var lastErrorLog = 0;

    // ---------------------------------------------------------------------
    // 基础工具
    // ---------------------------------------------------------------------

    function isDevOrigin() {
        return window.__WLT_DEV__ === true;
    }

    function log() {
        if (!isDevOrigin()) { return; }
        try {
            var args = Array.prototype.slice.call(arguments);
            fetch(window.location.origin + "/__log", {
                method: "POST",
                headers: { "Content-Type": "text/plain;charset=UTF-8" },
                body: JSON.stringify(args)
            }).catch(function () {});
        } catch (e) {}
    }

    window.addEventListener("error", function (ev) {
        log("window.error", ev.message, ev.filename, ev.lineno);
    });
    window.addEventListener("unhandledrejection", function (ev) {
        log("unhandledrejection", String(ev.reason));
    });

    function $(id) { return document.getElementById(id); }

    function storeGet(key) {
        try {
            var v = window.Application && window.Application.PluginStorage
                ? window.Application.PluginStorage.getItem(key) : "";
            if (v !== undefined && v !== null && v !== "") { return String(v); }
        } catch (e) {}
        try { return localStorage.getItem(key) || ""; } catch (e) { return ""; }
    }

    function storeSet(key, value) {
        value = String(value);
        try {
            if (window.Application && window.Application.PluginStorage) {
                window.Application.PluginStorage.setItem(key, value);
            }
        } catch (e) {}
        try { localStorage.setItem(key, value); } catch (e) {}
    }

    function sanitizeSettings(raw) {
        var src = raw && typeof raw === "object" ? raw : {};
        var s = {
            provider: src.provider === "ai" ? "ai" : "mymemory",
            apiKey: String(src.apiKey || "").trim(),
            model: String(src.model || "").trim() || DEFAULT_SETTINGS.model,
            baseUrl: String(src.baseUrl || "").trim() || DEFAULT_SETTINGS.baseUrl,
            debounceMs: Number(src.debounceMs)
        };
        if (!isFinite(s.debounceMs) || s.debounceMs < 300 || s.debounceMs > 3000) {
            s.debounceMs = DEFAULT_SETTINGS.debounceMs;
        }
        return s;
    }

    function loadSettings() {
        try {
            var raw = storeGet(STORE_KEY);
            if (raw) { return sanitizeSettings(JSON.parse(raw)); }
        } catch (e) {}
        return sanitizeSettings(DEFAULT_SETTINGS);
    }

    function saveSettingsToStore() {
        try { storeSet(STORE_KEY, JSON.stringify(state.settings)); } catch (e) {}
    }

    function getApp() {
        try { return window.Application || null; } catch (e) { return null; }
    }

    function providerLabel() {
        var s = state.settings;
        if (s.provider === "ai") {
            var m = s.model || "deepseek-chat";
            return m.length > 22 ? m.slice(0, 21) + "…" : m;
        }
        return "MyMemory 免费";
    }

    function providerFullLabel() {
        var s = state.settings;
        if (s.provider === "ai") { return "AI · " + (s.model || "deepseek-chat"); }
        return "MyMemory 免费";
    }

    // ---------------------------------------------------------------------
    // WPS 文档读取
    // ---------------------------------------------------------------------

    function cleanParagraphText(raw) {
        return String(raw || "")
            .replace(/\u000b/g, "\n")              // 手动换行符 → 换行
            .replace(/[\u0000-\u0008\u000C\u000E-\u001F\u007F]/g, "")
            .replace(/\r\n/g, "\n")
            .replace(/\r/g, "\n")
            .replace(/\n+$/g, "")
            .replace(/[ \t\u00a0]+$/g, "")
            .replace(/^[ \t\u00a0]+/g, "");
    }

    /**
     * 读取光标所在段落。返回 { ok, text, id, docId, start, end, raw }。
     * 任何一步失败都不抛异常，交给外层给出友好提示。
     */
    function readContext() {
        var app;
        try { app = getApp(); } catch (e) { app = null; }
        if (!app) { return { ok: false, reason: "no-app" }; }

        var doc = null;
        try { doc = app.ActiveDocument; } catch (e) {}
        if (!doc) { return { ok: false, reason: "no-document" }; }

        var sel = null;
        try { sel = app.Selection; } catch (e) {}
        if (!sel) { return { ok: false, reason: "no-selection" }; }

        var para = null;
        try {
            var paras = sel.Paragraphs;
            if (!paras || !paras.Count) { return { ok: false, reason: "no-paragraph" }; }
            para = paras.Item(1);
        } catch (e) { return { ok: false, reason: "no-paragraph" }; }
        if (!para) { return { ok: false, reason: "no-paragraph" }; }

        var raw = "";
        try { raw = String(para.Range.Text || ""); } catch (e) { return { ok: false, reason: "no-text" }; }

        var text = cleanParagraphText(raw);
        var id = "";
        try { id = String(para.ID || ""); } catch (e) { id = ""; }
        var start = -1, end = -1;
        try { start = Number(para.Range.Start); end = Number(para.Range.End); } catch (e) {}
        if (!id) { id = "range-" + start + "-" + end; }

        var docId = "";
        try { docId = String(doc.DocID !== undefined ? doc.DocID : (doc.Name || "")); } catch (e) {}

        return {
            ok: true,
            text: text,
            raw: raw,
            id: id,
            docId: docId,
            start: start,
            end: end,
            isOurTranslation: text.replace(/^\s+/, "").indexOf(PREFIX.trim()) === 0,
            hasLatin: /[A-Za-z]/.test(text),
            cjkCount: (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length,
            latinCount: (text.match(/[A-Za-z]/g) || []).length
        };
    }

    function looksLikeEnglish(ctx) {
        // 以拉丁字母为主（允许夹杂数字、标点、少少量中文）；纯数字/符号不翻译。
        return ctx.hasLatin && ctx.latinCount >= 1 && ctx.cjkCount <= ctx.latinCount;
    }

    // ---------------------------------------------------------------------
    // 翻译服务
    // ---------------------------------------------------------------------

    function fetchWithTimeout(url, options, outerSignal, timeoutMs) {
        var controller = new AbortController();
        var timedOut = false;
        var onOuterAbort = function () {
            try { controller.abort(); } catch (e) {}
        };
        if (outerSignal) {
            if (outerSignal.aborted) { onOuterAbort(); }
            else { outerSignal.addEventListener("abort", onOuterAbort, { once: true }); }
        }
        var timer = setTimeout(function () {
            timedOut = true;
            try { controller.abort(); } catch (e) {}
        }, timeoutMs);

        var opts = {};
        for (var k in options) { if (Object.prototype.hasOwnProperty.call(options, k)) { opts[k] = options[k]; } }
        opts.signal = controller.signal;

        return fetch(url, opts).then(function (resp) {
            return resp;
        }, function (err) {
            if (timedOut) { throw new UserError("TIMEOUT", "翻译超时了，请稍后重试。"); }
            throw err;
        }).then(function (resp) {
            clearTimeout(timer);
            if (outerSignal) { outerSignal.removeEventListener("abort", onOuterAbort); }
            return resp;
        }, function (err) {
            clearTimeout(timer);
            if (outerSignal) { outerSignal.removeEventListener("abort", onOuterAbort); }
            throw err;
        });
    }

    var decodeArea = null;
    function decodeEntities(s) {
        if (!s || s.indexOf("&") === -1) { return s; }
        if (!decodeArea) { decodeArea = document.createElement("textarea"); }
        decodeArea.innerHTML = s;
        return decodeArea.value;
    }

    function splitForMyMemory(line, maxLen) {
        var chunks = [];
        var rest = line;
        while (rest.length > maxLen) {
            var cut = -1;
            var lower = Math.floor(maxLen * 0.55);
            for (var i = maxLen; i >= lower; i--) {
                if (/[\s,;:.!?，。；：！？、]/.test(rest.charAt(i))) { cut = i + 1; break; }
            }
            if (cut < lower) { cut = maxLen; }
            chunks.push(rest.slice(0, cut));
            rest = rest.slice(cut);
        }
        if (rest.length) { chunks.push(rest); }
        return chunks;
    }

    function myMemoryOne(chunk, outerSignal) {
        var url = "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(chunk) + "&langpair=en%7Czh-CN";
        return fetchWithTimeout(url, { method: "GET", cache: "no-store" }, outerSignal, 16000).then(function (resp) {
            return resp.text().then(function (bodyText) {
                var data = null;
                try { data = JSON.parse(bodyText); } catch (e) {}
                if (!data) {
                    throw new UserError("FREE_SERVICE", "免费翻译服务返回了异常内容。请稍后重试，或在设置里切换到 AI 引擎。");
                }
                var t = data.responseData && data.responseData.translatedText ? String(data.responseData.translatedText) : "";
                if (data.quotaFinished === true || /MYMEMORY WARNING|USED ALL AVAILABLE FREE TRANSLATIONS/i.test(t)) {
                    throw new UserError("QUOTA", "MyMemory 今天的免费翻译额度用完了。可以稍后重试，或点右上角齿轮切换到 DeepSeek AI 翻译。");
                }
                var status = Number(data.responseStatus || 0);
                if (status === 429 || resp.status === 429) {
                    throw new UserError("QUOTA", "MyMemory 今天的免费翻译额度用完了。可以稍后重试，或点右上角齿轮切换到 DeepSeek AI 翻译。");
                }
                if (!resp.ok || (status && status !== 200)) {
                    var detail = data.responseDetails ? String(data.responseDetails) : ("HTTP " + resp.status);
                    throw new UserError("FREE_SERVICE", "免费翻译服务暂时不可用（" + detail.slice(0, 80) + "）。可以重试，或在设置里切换到 AI 引擎。");
                }
                t = decodeEntities(t).trim();
                if (!t) { throw new UserError("EMPTY", "翻译服务没有返回译文，请重试。"); }
                return t;
            });
        }, function (err) {
            if (err && err.userFacing) { throw err; }
            if (err && err.name === "AbortError") { throw err; }
            throw new UserError("NETWORK", "连不上免费翻译服务（MyMemory）。请检查网络后重试，或在设置里切换到 AI 引擎。");
        });
    }

    function translateMyMemory(text, outerSignal) {
        var lines = text.split(/\n+/);
        var outLines = [];
        var chain = Promise.resolve();
        lines.forEach(function (line, idx) {
            chain = chain.then(function () {
                var trimmed = line.trim();
                if (!trimmed) { outLines[idx] = ""; return; }
                var chunks = splitForMyMemory(trimmed, 430);
                var out = "";
                var chain2 = Promise.resolve();
                chunks.forEach(function (chunk) {
                    chain2 = chain2.then(function () {
                        return myMemoryOne(chunk.trim(), outerSignal).then(function (t) {
                            out += t;
                        });
                    });
                });
                return chain2.then(function () { outLines[idx] = out.trim(); });
            });
        });
        return chain.then(function () {
            return outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
        });
    }

    function translateAI(text, settings, outerSignal) {
        var s = settings;
        if (!s.apiKey) {
            throw new UserError("NO_KEY", "还没有填写 AI 引擎的 API Key。点右上角齿轮打开设置，选“DeepSeek / OpenAI 兼容接口”并填入密钥。");
        }
        var base = String(s.baseUrl || "").trim().replace(/\/+$/, "");
        if (!/^https?:\/\//i.test(base)) {
            throw new UserError("BAD_URL", "API Base URL 格式不对，需要以 https:// 开头。请点右上角齿轮修改。");
        }
        var endpoint = /\/chat\/completions$/i.test(base) ? base : base + "/chat/completions";
        var model = String(s.model || "").trim() || "deepseek-chat";
        var payload = JSON.stringify({
            model: model,
            messages: [
                { role: "system", content: SYSTEM_PROMPT },
                { role: "user", content: text }
            ],
            temperature: 0.2,
            stream: false
        });
        var headers = {
            "Content-Type": "application/json",
            "Authorization": "Bearer " + s.apiKey
        };

        var p = Promise.resolve().then(function () {
            return fetchWithTimeout(endpoint, { method: "POST", headers: headers, body: payload }, outerSignal, 50000);
        }).then(function (resp) {
            return resp.text().then(function (bodyText) {
                var data = null;
                try { data = JSON.parse(bodyText); } catch (e) {}
                if (!resp.ok) {
                    var detail = "";
                    if (data && data.error) { detail = data.error.message || (typeof data.error === "string" ? data.error : ""); }
                    if (!detail && data && data.message) { detail = String(data.message); }
                    if (!detail) { detail = String(bodyText || "").slice(0, 160); }
                    var code = "AI_" + resp.status;
                    var msg;
                    if (resp.status === 401 || resp.status === 403) {
                        msg = "API Key 无效或没有权限（HTTP " + resp.status + "）。请在设置里检查密钥和接口地址。";
                    } else if (resp.status === 402) {
                        msg = "AI 服务账户余额不足（HTTP 402）。请到对应平台充值，或改用免费引擎。";
                    } else if (resp.status === 404) {
                        msg = "连不上该接口或模型不存在（HTTP 404）。请检查 Base URL 和模型名。";
                    } else if (resp.status === 429) {
                        msg = "AI 接口请求太频繁或额度已用完（HTTP 429）。请稍后重试。";
                    } else if (resp.status >= 500) {
                        msg = "AI 服务暂时不可用（HTTP " + resp.status + "），请稍后重试。";
                    } else {
                        msg = "AI 接口返回错误（HTTP " + resp.status + "）：" + detail.slice(0, 140);
                    }
                    throw new UserError(code, msg);
                }
                if (!data) {
                    throw new UserError("AI_BAD_RESPONSE", "AI 接口返回了无法解析的内容。请检查 Base URL 是否为 OpenAI 兼容的对话接口。");
                }
                var content = data.choices && data.choices[0] && data.choices[0].message
                    ? data.choices[0].message.content : "";
                if (Array.isArray(content)) {
                    content = content.map(function (part) { return typeof part === "string" ? part : (part && part.text ? part.text : ""); }).join("");
                }
                var out = String(content || "").trim();
                out = out.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
                out = out.replace(/^(?:译文|翻译|中文译文)\s*[:：]\s*/, "").trim();
                if (!out) {
                    throw new UserError("AI_EMPTY", "AI 服务没有返回译文，请稍后重试。");
                }
                return out;
            });
        }).catch(function (err) {
            if (err && err.userFacing) { throw err; }
            if (err && err.name === "AbortError") { throw err; }
            if (err && err.name === "TypeError") {
                throw new UserError("NETWORK_AI", "连不上 AI 接口。请检查网络、Base URL 是否正确，或该接口是否允许此加载项跨域调用。");
            }
            throw new UserError("NETWORK_AI", "AI 翻译出错：" + String(err && err.message ? err.message : err).slice(0, 120));
        });
        return p;
    }

    function translateText(text, settings, signal) {
        if (settings.provider === "ai") { return translateAI(text, settings, signal); }
        return translateMyMemory(text, signal);
    }

    function cacheKey(text) {
        var s = state.settings;
        return (s.provider === "ai" ? ("ai|" + s.baseUrl + "|" + s.model) : "mm") + "|" + text;
    }

    function cacheSet(key, value) {
        if (cache.size >= 200) {
            var first = cache.keys().next();
            if (!first.done) { cache.delete(first.value); }
        }
        cache.set(key, value);
    }

    // ---------------------------------------------------------------------
    // 界面更新
    // ---------------------------------------------------------------------

    function cacheEls() {
        [
            "statusPill", "statusText", "btnInsert", "btnCopy", "btnPause", "btnSettings",
            "sourceText", "translationText", "providerBadge", "errorBox", "errorText",
            "btnRetry", "toast", "settingsLayer", "selProvider", "selDebounce", "aiFields",
            "inpBaseUrl", "inpModel", "inpApiKey", "freeNote", "aiNote", "settingsMsg",
            "btnTest", "btnSaveSettings", "btnCloseSettings"
        ].forEach(function (id) { els[id] = $(id); });
    }

    function setStatus(tone, text) {
        state.status = tone;
        els.statusPill.className = "status-pill tone-" + tone;
        els.statusText.textContent = text;
    }

    function updateProviderBadge() {
        els.providerBadge.textContent = providerFullLabel();
        els.providerBadge.title = state.settings.provider === "ai"
            ? ("当前 AI 接口：" + state.settings.baseUrl)
            : "当前使用 MyMemory 免费翻译接口";
    }

    function canUseTranslation() {
        return !!state.translation && state.translationKey === state.lastKey && state.translationKey !== "" &&
            state.translationKey.indexOf("__") !== 0;
    }

    function updateControls() {
        var usable = canUseTranslation();
        els.btnInsert.disabled = !usable || state.inserting;
        els.btnCopy.disabled = !usable;
        els.btnPause.textContent = state.enabled ? "暂停" : "继续";
        els.btnPause.title = state.enabled ? "暂停实时翻译" : "继续实时翻译";
        els.btnPause.classList.toggle("is-paused", !state.enabled);
    }

    function showSourcePlaceholder(text) {
        els.sourceText.textContent = text;
        els.sourceText.classList.add("placeholder");
        els.sourceText.title = "";
    }

    function showSource(text) {
        els.sourceText.textContent = text;
        els.sourceText.classList.remove("placeholder");
        els.sourceText.title = text;
    }

    function showTranslationPlaceholder(text, loading) {
        els.translationText.hidden = false;
        els.translationText.textContent = text;
        els.translationText.classList.add("placeholder");
        els.translationText.classList.toggle("loading", !!loading);
        els.errorBox.hidden = true;
    }

    function showTranslation(text) {
        els.translationText.hidden = false;
        els.translationText.classList.remove("placeholder", "loading");
        els.translationText.textContent = text;
        els.errorBox.hidden = true;
    }

    function showError(err) {
        state.errorCode = err.code || "ERROR";
        state.errorMessage = err.message || "翻译失败，请稍后重试。";
        state.translation = "";
        state.translationKey = "";
        els.translationText.hidden = true;
        els.errorBox.hidden = false;
        els.errorText.textContent = state.errorMessage;
        setStatus("error", "翻译失败");
        updateControls();
    }

    function toast(text) {
        els.toast.textContent = text;
        els.toast.classList.add("show");
        if (toastTimer) { clearTimeout(toastTimer); }
        toastTimer = setTimeout(function () {
            els.toast.classList.remove("show");
            toastTimer = null;
        }, 2400);
    }

    // ---------------------------------------------------------------------
    // 实时跟随主循环
    // ---------------------------------------------------------------------

    function cancelPending() {
        state.gen++;
        if (state.timer) {
            clearTimeout(state.timer);
            state.timer = null;
        }
        if (state.controller) {
            try { state.controller.abort(); } catch (e) {}
            state.controller = null;
        }
    }

    function handleNoDocument() {
        cancelPending();
        state.lastKey = "__no_document__";
        state.ctx = null;
        state.translation = "";
        state.translationKey = "";
        showSourcePlaceholder("请先打开或新建一个 WPS 文字文档");
        showTranslationPlaceholder("打开文档后，在英文段落里输入即可看到中文译文");
        setStatus("idle", "未打开文档");
        updateControls();
    }

    function tick(force) {
        if (!state.enabled) { return; }
        if (Date.now() < state.suppressUntil) { return; }

        var ctx;
        try { ctx = readContext(); } catch (e) {
            if (Date.now() - lastErrorLog > 3000) {
                lastErrorLog = Date.now();
                log("readContext threw", String(e));
            }
            return;
        }
        if (!ctx.ok) {
            if (force || state.lastKey !== "__no_document__") { handleNoDocument(); }
            return;
        }

        var key = (ctx.docId || "") + "\u001f" + (ctx.id || "") + "\u001f" + ctx.text;
        if (!force && key === state.lastKey) { return; }

        // 新段落 / 有新输入：取消上一个尚未返回的请求。
        cancelPending();
        state.lastKey = key;
        state.ctx = ctx;
        state.translation = "";
        state.translationKey = "";
        state.errorCode = "";
        state.errorMessage = "";
        els.translationText.hidden = false;
        els.errorBox.hidden = true;
        log("context", {
            docId: ctx.docId, id: ctx.id, start: ctx.start, end: ctx.end,
            text: ctx.text.slice(0, 80), ourTranslation: ctx.isOurTranslation,
            latin: ctx.latinCount, cjk: ctx.cjkCount
        });

        if (!ctx.text) {
            showSourcePlaceholder("等待输入…在英文段落里开始打字");
            showTranslationPlaceholder("中文译文会实时显示在这里");
            setStatus("idle", "等待输入");
            updateControls();
            return;
        }

        showSource(ctx.text);

        if (ctx.isOurTranslation) {
            showTranslationPlaceholder("这是“〔译〕”译文段落。把光标移回英文段落继续输入即可。");
            setStatus("idle", "译文段落");
            updateControls();
            try { logDocumentStructure(getApp().ActiveDocument); } catch (e) {}
            return;
        }

        if (!looksLikeEnglish(ctx)) {
            showTranslationPlaceholder(ctx.hasLatin
                ? "这段以中文为主，不自动翻译。"
                : "这段没有检测到英文，不自动翻译。");
            setStatus("idle", "未检测到英文");
            updateControls();
            return;
        }

        var ck = cacheKey(ctx.text);
        if (cache.has(ck)) {
            state.translation = cache.get(ck);
            state.translationKey = key;
            showTranslation(state.translation);
            setStatus("done", "已更新");
            updateControls();
            return;
        }

        showTranslationPlaceholder("正在翻译…", true);
        setStatus("working", "翻译中…");
        updateControls();

        var gen = state.gen;
        var delay = state.settings.debounceMs || 700;
        state.timer = setTimeout(function () {
            state.timer = null;
            translateCurrent(ctx, key, gen);
        }, delay);
    }

    function translateCurrent(ctx, key, gen) {
        if (!state.enabled || gen !== state.gen) { return; }

        var ctl = new AbortController();
        state.controller = ctl;
        var input = ctx.text;
        var truncated = false;
        if (input.length > MAX_TRANSLATE_CHARS) {
            input = input.slice(0, MAX_TRANSLATE_CHARS);
            truncated = true;
        }

        var settingsSnapshot = state.settings;
        translateText(input, settingsSnapshot, ctl.signal).then(function (translation) {
            if (gen !== state.gen || state.controller !== ctl) { return; }
            state.controller = null;
            var out = String(translation || "").trim();
            if (!out) { throw new UserError("EMPTY", "翻译服务没有返回译文，请重试。"); }
            state.translation = out;
            state.translationKey = key;
            state.errorCode = "";
            state.errorMessage = "";
            cacheSet(cacheKey(ctx.text), out);
            showTranslation(out);
            setStatus("done", truncated ? "已更新（原文过长，仅翻译前 " + MAX_TRANSLATE_CHARS + " 字）" : "已更新");
            updateControls();
            log("translated", { provider: settingsSnapshot.provider, chars: ctx.text.length, outChars: out.length, ms: Date.now() });
        }).catch(function (err) {
            if (gen !== state.gen || state.controller !== ctl) {
                log("stale error ignored", String(err));
                return;
            }
            state.controller = null;
            var userErr = err && err.userFacing ? err : new UserError("UNKNOWN", "翻译失败：" + String(err && err.message ? err.message : err).slice(0, 120));
            showError(userErr);
            log("translate error", userErr.code, userErr.message);
        });
    }

    function retryCurrent() {
        if (!state.enabled) {
            state.enabled = true;
            storeSet(ENABLED_KEY, "1");
        }
        state.lastKey = null;
        tick(true);
    }

    // ---------------------------------------------------------------------
    // 暂停 / 复制 / 插入正文
    // ---------------------------------------------------------------------

    function togglePaused() {
        state.enabled = !state.enabled;
        storeSet(ENABLED_KEY, state.enabled ? "1" : "0");
        if (state.enabled) {
            state.lastKey = null;
            tick(true);
        } else {
            cancelPending();
            setStatus("paused", "已暂停");
        }
        updateControls();
    }

    function copyCurrent() {
        if (!canUseTranslation()) { return; }
        try {
            WltCopyText(state.translation).then(function (ok) {
                toast(ok === false ? "复制失败，请手动选择译文复制" : "已复制译文");
            });
        } catch (e) {
            toast("复制失败，请手动选择译文复制");
        }
    }

    function styleTranslationRange(doc, start, length) {
        try {
            var r = doc.Range(start, start + length);
            if (!r) { return; }
            // Wps.WdColor 在 WPS 文字 JS API 中使用 BGR 数值；灰色是左右对称的，不受影响。
            r.Font.Color = 0x6f6f6f;
            r.Font.Italic = 0;
            r.Font.Bold = 0;
            // 段落标记/新段落继承原段落格式；再补一点细微的左边距，便于区分原文与译文。
            try { r.ParagraphFormat.LeftIndent = 12; } catch (e) {}
            try { r.Font.Size = 10.5; } catch (e) {}
            // 如果原文是项目符号/编号列表，新段落不要继承编号，否则译文会多一个列表项。
            try { r.ListFormat.RemoveNumbers(); } catch (e) {}
            var prefixLen = PREFIX.length;
            if (length > prefixLen) {
                try {
                    var pr = doc.Range(start, start + prefixLen);
                    pr.Font.Color = 0xeb6325; // BGR: #2563eb 的蓝色
                } catch (e) {}
            }
        } catch (e) {
            log("styleTranslationRange error", String(e));
        }
    }

    function paragraphText(para) {
        try { return cleanParagraphText(para.Range.Text || ""); } catch (e) { return ""; }
    }

    function insertOrUpdateTranslationParagraph(doc, srcPara, transLine) {
        var next = null;
        try { next = srcPara.Next(1); } catch (e) { next = null; }
        var updated = false;

        if (next && next.Range && paragraphText(next).replace(/^\s+/, "").indexOf(PREFIX.trim()) === 0) {
            // 已有本插件插入的译文段落：原地更新，不重复插入。
            var nRange = next.Range;
            var nStart = Number(nRange.Start);
            var nEnd = Number(nRange.End);
            if (isFinite(nStart) && isFinite(nEnd) && nEnd > nStart) {
                var contentEnd = nEnd - 1; // 不含段落标记
                var r = doc.Range(nStart, Math.max(nStart, contentEnd));
                r.Text = transLine;
                styleTranslationRange(doc, nStart, transLine.length);
                updated = true;
                log("updated existing translation paragraph", { start: nStart, end: nEnd, newLen: transLine.length });
            }
        }
        if (updated) { return true; }

        // 在源段落末尾（段落标记之后、下一段之前）插入一行新译文。
        var sRange = srcPara.Range;
        var pos = Number(sRange.End);
        if (!isFinite(pos)) { throw new Error("无法取得段落位置"); }
        var ins = doc.Range(pos, pos);
        ins.InsertAfter(transLine + "\r");
        styleTranslationRange(doc, pos, transLine.length);
        log("inserted translation paragraph", { pos: pos, text: transLine });
        return false;
    }

    function logDocumentStructure(doc) {
        if (!isDevOrigin()) { return; }
        try {
            var ps = doc.Paragraphs;
            var count = ps.Count;
            log("doc structure", { count: count, selStart: Number(window.Application.Selection.Start), selEnd: Number(window.Application.Selection.End) });
            for (var i = 1; i <= Math.min(count, 12); i++) {
                try {
                    var p = ps.Item(i);
                    var r = p.Range;
                    log("para " + i, {
                        id: String(p.ID || ""),
                        start: r.Start, end: r.End,
                        text: String(r.Text || "").slice(0, 90),
                        color: r.Font.Color, size: r.Font.Size, bold: r.Font.Bold, italic: r.Font.Italic,
                        hidden: r.Font.Hidden, name: r.Font.Name, nameAscii: r.Font.NameAscii,
                        indent: r.ParagraphFormat.LeftIndent,
                        spaceBefore: r.ParagraphFormat.SpaceBefore, spaceAfter: r.ParagraphFormat.SpaceAfter,
                        lineSpacingRule: r.ParagraphFormat.LineSpacingRule, lineSpacing: r.ParagraphFormat.LineSpacing
                    });
                } catch (e) { log("para log error", i, String(e)); }
            }
        } catch (e) { log("logDocumentStructure error", String(e)); }
    }

    function insertCurrent() {
        if (!canUseTranslation() || state.inserting) { return; }
        var app = getApp();
        if (!app) { toast("没有连接到 WPS，请重新打开面板"); return; }

        var ctxNow;
        try { ctxNow = readContext(); } catch (e) { ctxNow = null; }
        if (!ctxNow || !ctxNow.ok || ctxNow.text !== state.ctx.text || ctxNow.id !== state.ctx.id) {
            toast("原文已经变化，请等译文更新后再插入");
            return;
        }

        state.inserting = true;
        updateControls();
        try {
            var doc = app.ActiveDocument;
            var sel = app.Selection;
            var srcPara = sel.Paragraphs.Item(1);
            var transLine = PREFIX + state.translation.replace(/\s*\n+\s*/g, " ").replace(/[\r\u000b]+/g, " ").trim();
            var wasUpdate = insertOrUpdateTranslationParagraph(doc, srcPara, transLine);
            state.suppressUntil = Date.now() + 800;
            toast(wasUpdate ? "已更新原文下方的译文" : "已插入到英文段落下方");
            log("insert success", { updated: wasUpdate });
            logDocumentStructure(doc);
        } catch (e) {
            log("insert failed", String(e), e && e.stack ? e.stack : "");
            toast("没能插入译文：" + String(e && e.message ? e.message : e).slice(0, 80));
        } finally {
            state.inserting = false;
            updateControls();
        }
    }

    // ---------------------------------------------------------------------
    // 设置面板
    // ---------------------------------------------------------------------

    function syncProviderForm() {
        var isAI = els.selProvider.value === "ai";
        els.aiFields.hidden = !isAI;
        els.freeNote.hidden = isAI;
        els.aiNote.hidden = !isAI;
    }

    function setSettingsMsg(text, kind) {
        els.settingsMsg.textContent = text || "";
        els.settingsMsg.className = "settings-msg" + (kind ? " " + kind : "");
    }

    function openSettings() {
        if (!els.settingsLayer) { return; }
        els.selProvider.value = state.settings.provider;
        els.selDebounce.value = String(state.settings.debounceMs);
        if (["400", "700", "1100", "1600"].indexOf(String(state.settings.debounceMs)) === -1) {
            els.selDebounce.value = "700";
        }
        els.inpBaseUrl.value = state.settings.baseUrl;
        els.inpModel.value = state.settings.model;
        els.inpApiKey.value = state.settings.apiKey;
        syncProviderForm();
        setSettingsMsg("", "");
        state.settingsOpen = true;
        els.settingsLayer.hidden = false;
        try { els.selProvider.focus(); } catch (e) {}
        log("settings opened");
    }

    function closeSettings() {
        state.settingsOpen = false;
        els.settingsLayer.hidden = true;
        if (state.testCtl) { try { state.testCtl.abort(); } catch (e) {} state.testCtl = null; }
        state.testSeq++;
    }

    function readSettingsForm() {
        var d = Number(els.selDebounce.value) || 700;
        return sanitizeSettings({
            provider: els.selProvider.value,
            apiKey: els.inpApiKey.value,
            model: els.inpModel.value,
            baseUrl: els.inpBaseUrl.value,
            debounceMs: d
        });
    }

    function validateDraft(draft) {
        if (draft.provider === "ai") {
            if (!draft.apiKey) { return "请先填写 API Key。"; }
            if (!/^https?:\/\//i.test(draft.baseUrl)) { return "API Base URL 需要以 https:// 开头。"; }
            if (!draft.model) { return "请填写模型名称，例如 deepseek-chat。"; }
        }
        return "";
    }

    function saveSettingsFromForm() {
        var draft = readSettingsForm();
        var problem = validateDraft(draft);
        if (problem) {
            setSettingsMsg(problem, "error");
            return;
        }
        state.settings = draft;
        saveSettingsToStore();
        updateProviderBadge();
        closeSettings();
        cancelPending();
        state.lastKey = null;
        log("settings saved", { provider: draft.provider, model: draft.model, baseUrl: draft.baseUrl, hasKey: !!draft.apiKey });
        toast("已保存，正在用新设置翻译当前段落");
        tick(true);
    }

    function testConnection() {
        var draft = readSettingsForm();
        var problem = validateDraft(draft);
        if (problem) {
            setSettingsMsg(problem, "error");
            return;
        }
        var seq = ++state.testSeq;
        if (state.testCtl) { try { state.testCtl.abort(); } catch (e) {} }
        var ctl = new AbortController();
        state.testCtl = ctl;
        els.btnTest.disabled = true;
        els.btnTest.textContent = "测试中…";
        setSettingsMsg("正在发送测试句：Hello! This is a connection test.", "");
        translateText("Hello! This is a translation connection test.", draft, ctl.signal).then(function (out) {
            if (seq !== state.testSeq) { return; }
            state.testCtl = null;
            els.btnTest.disabled = false;
            els.btnTest.textContent = "测试连接";
            setSettingsMsg("连接成功，译文： " + out, "ok");
        }).catch(function (err) {
            if (seq !== state.testSeq) { return; }
            state.testCtl = null;
            els.btnTest.disabled = false;
            els.btnTest.textContent = "测试连接";
            setSettingsMsg("连接失败：" + String(err && err.userFacing ? err.message : (err && err.message ? err.message : err)), "error");
        });
    }

    function checkRibbonCommand() {
        try {
            var token = storeGet(OPEN_SETTINGS_KEY);
            if (token) {
                storeSet(OPEN_SETTINGS_KEY, "");
                openSettings();
            }
        } catch (e) {}
    }

    // 开发服务器专用：可通过 POST /__cmd 向面板发送一段调试表达式，便于在真实 WPS 中验证 API。
    // 仅当面板由本地开发服务器（127.0.0.1 / localhost）提供时才启用。
    var devLastCmdId = 0;
    function checkDevCommand() {
        if (!isDevOrigin()) { return; }
        fetch(window.location.origin + "/__cmd?t=" + Date.now(), { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (d) {
            if (d && d.id && d.id !== devLastCmdId) {
                devLastCmdId = d.id;
                try {
                    (0, eval)(d.cmd);
                    log("devcmd ok", d.id);
                } catch (e) { log("devcmd error", String(e)); }
            }
        }).catch(function () {});
    }

    // ---------------------------------------------------------------------
    // 事件绑定和启动
    // ---------------------------------------------------------------------

    function handleWpsEvent() {
        // 事件回调里不直接大量调用 WPS API；用零延时切到下一次事件循环。
        setTimeout(function () { try { tick(false); } catch (e) {} }, 60);
    }

    function registerWpsEvents() {
        var app = getApp();
        if (!app || !app.ApiEvent || !app.ApiEvent.AddApiEventListener) {
            log("ApiEvent not available");
            return;
        }
        var names = ["DocumentChange", "WindowSelectionChange", "DocumentOpen", "DocumentNew", "WindowActivate"];
        names.forEach(function (name) {
            try {
                app.ApiEvent.AddApiEventListener(name, handleWpsEvent);
                log("registered event", name);
            } catch (e) {
                log("register event failed", name, String(e));
            }
        });
    }

    function bindUiEvents() {
        els.btnSettings.addEventListener("click", function () {
            if (state.settingsOpen) { closeSettings(); } else { openSettings(); }
        });
        els.btnCloseSettings.addEventListener("click", closeSettings);
        els.settingsLayer.addEventListener("click", function (ev) {
            if (ev.target === els.settingsLayer) { closeSettings(); }
        });
        els.btnPause.addEventListener("click", togglePaused);
        els.btnCopy.addEventListener("click", copyCurrent);
        els.btnInsert.addEventListener("click", insertCurrent);
        els.btnRetry.addEventListener("click", retryCurrent);
        els.selProvider.addEventListener("change", function () { setSettingsMsg("", ""); syncProviderForm(); });
        els.btnSaveSettings.addEventListener("click", saveSettingsFromForm);
        els.btnTest.addEventListener("click", testConnection);
        document.addEventListener("keydown", function (ev) {
            if (ev.key === "Escape" && state.settingsOpen) { closeSettings(); }
        });
        // 避免在输入框里按 Ctrl+S 触发 WPS 的保存（只影响本面板输入框）。
        ["inpBaseUrl", "inpModel", "inpApiKey"].forEach(function (id) {
            els[id].addEventListener("keydown", function (ev) {
                if (ev.key === "Enter") { ev.preventDefault(); testConnection(); }
            });
        });
    }

    // WPS 的 TaskPane 高度必须在面板真正显示出来之后设置才生效。
    // 在 ribbon 里创建后立即设置经常会被忽略（面板会缩成只有标题栏），所以这里在页面
    // 加载完成后补一次尺寸调整，并留出布局稳定的短暂时间。
    function tunePaneHeight() {
        var attempt = arguments.length ? arguments[0] : 1;
        try {
            var app = getApp();
            if (!app) { return; }
            var id = storeGet("wlt.taskpane.id.v1");
            if (!id) { log("tunePaneHeight: no pane id"); return; }
            var pane = app.GetTaskPane(Number(id));
            if (!pane) { log("tunePaneHeight: no pane object"); return; }
            var before = { height: pane.Height, width: pane.Width, dock: pane.DockPosition, visible: pane.Visible };
            setTimeout(function () {
                try {
                    var target = Math.round(292 * (window.devicePixelRatio || 1));
                    pane.Height = target;
                    log("pane height adjusted", before, { target: target });
                    setTimeout(function () {
                        try {
                            log("pane geometry after adjust", {
                                height: pane.Height, width: pane.Width, dock: pane.DockPosition,
                                visible: pane.Visible, innerWidth: window.innerWidth, innerHeight: window.innerHeight
                            });
                            // 窗口刚启动、高度还没稳定时，WPS 可能忽略第一次 Height 设置；稍后重试几次。
                            if (window.innerHeight < 180 && attempt < 8 && pane.Visible) {
                                tunePaneHeight(attempt + 1);
                            }
                        } catch (e2) {}
                    }, 500);
                } catch (e) { log("tunePaneHeight set error", String(e)); }
            }, 350);
        } catch (e) { log("tunePaneHeight error", String(e)); }
    }

    function start() {
        cacheEls();
        state.settings = loadSettings();
        state.enabled = storeGet(ENABLED_KEY) !== "0";
        bindUiEvents();
        updateProviderBadge();
        updateControls();
        registerWpsEvents();
        checkRibbonCommand();
        tunePaneHeight();
        if (state.enabled) {
            tick(true);
        } else {
            setStatus("paused", "已暂停");
            showTranslationPlaceholder("实时翻译已暂停，点“继续”恢复");
        }
        // 轮询兜底：每 280ms 观察一次当前段落；没有变化时几乎零开销。
        setInterval(function () {
            checkRibbonCommand();
            checkDevCommand();
            if (!state.enabled) { return; }
            try { tick(false); } catch (e) {}
        }, 280);
        log("started", {
            hasApplication: !!getApp(),
            provider: state.settings.provider,
            enabled: state.enabled,
            viewport: [window.innerWidth, window.innerHeight],
            dpr: window.devicePixelRatio || 1,
            href: window.location.href
        });
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start);
    } else {
        start();
    }
})();
