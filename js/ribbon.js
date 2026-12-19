// 实时译注 · 功能区入口
// OnAddinLoad 是整个加载项里最先执行的函数。

var WLT_TASKPANE_STORAGE_KEY = "wlt.taskpane.id.v1";
var WLT_OPEN_SETTINGS_KEY = "wlt.openSettings.v1";

function OnAddinLoad(ribbonUI) {
    try {
        // 部分 WPS 版本会自动提供 Application.Enum，这里只是兜底。
        if (typeof window.Application.ribbonUI !== "object") {
            window.Application.ribbonUI = ribbonUI;
        }
    } catch (e) {
        // 忽略：功能区仍可正常显示。
    }
    return true;
}

function WltGetTaskPaneId() {
    var id = "";
    try {
        id = String(window.Application.PluginStorage.getItem(WLT_TASKPANE_STORAGE_KEY) || "");
    } catch (e) {
        id = "";
    }
    return id;
}

function WltEnsureTaskPane(openSettings) {
    var app = window.Application;
    var id = WltGetTaskPaneId();
    var pane = null;
    if (id) {
        try {
            pane = app.GetTaskPane(Number(id));
        } catch (e) {
            pane = null;
        }
    }
    if (!pane) {
        pane = app.CreateTaskPane(GetUrlPath() + "/ui/taskpane.html", "实时译注");
        try {
            app.PluginStorage.setItem(WLT_TASKPANE_STORAGE_KEY, String(pane.ID));
        } catch (e) {}
    }

    // WPS 的底部停靠位置是 3；先设置再显示，让译注条像字幕一样出现在窗口底部。
    try {
        pane.DockPosition = 3;
    } catch (e) {}

    if (!pane.Visible) {
        pane.Visible = true;
    }

    // 设置合适的初始高度（部分 WPS 版本 Height 单位是物理像素）。
    try {
        if (!app.PluginStorage.getItem("wlt.pane.sized.v1")) {
            pane.Height = Math.round(292 * (window.devicePixelRatio || 1));
            app.PluginStorage.setItem("wlt.pane.sized.v1", "1");
        }
    } catch (e) {}

    if (openSettings) {
        try {
            app.PluginStorage.setItem(WLT_OPEN_SETTINGS_KEY, String(Date.now()));
        } catch (e) {}
    }
    return pane;
}

function OnAction(control) {
    var eleId = control && control.Id ? control.Id : "";
    if (eleId === "wltShowPane") {
        // 如果面板已经可见，再点一次就收起；否则创建/显示。
        var existing = null;
        try {
            var id = WltGetTaskPaneId();
            if (id) {
                existing = window.Application.GetTaskPane(Number(id));
            }
        } catch (e) {}
        if (existing && existing.Visible) {
            try {
                existing.Visible = false;
            } catch (e) {}
        } else {
            WltEnsureTaskPane(false);
        }
    } else if (eleId === "wltOpenSettings") {
        WltEnsureTaskPane(true);
    }
    try {
        if (window.Application.ribbonUI && window.Application.ribbonUI.InvalidateControl) {
            window.Application.ribbonUI.InvalidateControl("wltShowPane");
        }
    } catch (e) {}
    return true;
}

function OnGetEnabled(control) {
    return true;
}

function GetImage(control) {
    var eleId = control && control.Id ? control.Id : "";
    if (eleId === "wltOpenSettings") {
        return "images/settings.svg";
    }
    return "images/translate.svg";
}
