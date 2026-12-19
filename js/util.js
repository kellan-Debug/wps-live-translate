// WPS 加载项的公共小工具。
// 这里只放不依赖 WPS 版本的基础函数，方便 ribbon 页面和 taskpane 复用。

function GetUrlPath() {
    var href = String(window.location.href);
    href = href.replace(/[?#].*$/, "");
    return href.substring(0, href.lastIndexOf("/"));
}

function WltCopyText(text) {
    // 优先使用浏览器剪贴板 API；旧版 CEF 里退回 execCommand。
    if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () {
            return WltCopyTextFallback(text);
        });
    }
    return Promise.resolve(WltCopyTextFallback(text));
}

function WltCopyTextFallback(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "0";
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try {
        ok = document.execCommand("copy");
    } catch (e) {
        ok = false;
    }
    document.body.removeChild(ta);
    return ok;
}
