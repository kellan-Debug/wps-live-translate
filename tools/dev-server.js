/*
 * 本地开发服务器（零依赖，仅用于开发调试）。
 *   node tools/dev-server.js [port]
 *
 * - 静态托管加载项文件
 * - /__log 接收 taskpane 发来的调试日志并追加到 tools/dev.log
 * - /__rev 供 taskpane 轮询，文件改动后自动刷新面板
 */
const http = require("http");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.argv[2] || process.env.WLT_PORT || 3889);
const LOG_FILE = path.join(__dirname, "dev.log");
const MIME = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8"
};
const SKIP_DIRS = new Set([".tools", "node_modules", ".git", "tools", "install"]);
let devCmdId = 0;
let devCmd = "";

function walk(dir, out) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
            if (SKIP_DIRS.has(ent.name)) continue;
            walk(path.join(dir, ent.name), out);
        } else {
            out.push(path.join(dir, ent.name));
        }
    }
    return out;
}

function revision() {
    let max = 0;
    for (const f of walk(ROOT, [])) {
        try {
            const m = fs.statSync(f).mtimeMs;
            if (m > max) max = m;
        } catch (e) {}
    }
    return String(Math.floor(max));
}

const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const pathname = decodeURIComponent(u.pathname);

    if (req.method === "POST" && pathname === "/__log") {
        let body = "";
        req.on("data", (chunk) => {
            body += chunk;
            if (body.length > 2 * 1024 * 1024) req.destroy();
        });
        req.on("end", () => {
            const line = new Date().toISOString() + " " + body.replace(/\s+/g, " ").slice(0, 4000);
            try { fs.appendFileSync(LOG_FILE, line + "\n"); } catch (e) {}
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("ok");
        });
        return;
    }
    if (pathname === "/__rev") {
        res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end(revision());
        return;
    }
    if (pathname === "/__cmd" && req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
            devCmdId += 1;
            devCmd = body;
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end(String(devCmdId));
        });
        return;
    }
    if (pathname === "/__cmd" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ id: devCmdId, cmd: devCmd }));
        return;
    }

    let rel = pathname === "/" ? "/index.html" : pathname;
    const filePath = path.resolve(ROOT, "." + rel);
    if (!filePath.startsWith(ROOT + path.sep)) {
        res.writeHead(403); res.end("Forbidden"); return;
    }
    fs.stat(filePath, (err, st) => {
        if (err || !st.isFile()) {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Not found: " + pathname);
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const headers = {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "Pragma": "no-cache"
        };
        if (ext === ".html" && pathname.endsWith("taskpane.html")) {
            let html = fs.readFileSync(filePath, "utf8");
            html = html.replace("<head>", '<head><script>window.__WLT_DEV__ = true;</script>');
            const inject = [
                "<script>(function(){var rev=null;setInterval(function(){",
                "fetch('/__rev?t='+Date.now(),{cache:'no-store'}).then(function(r){return r.text();}).then(function(t){",
                "if(rev===null){rev=t;return;} if(t!==rev){window.location.reload();}",
                "}).catch(function(){});},1200);})();</script>"
            ].join("");
            html = html.replace("</body>", inject + "</body>");
            res.writeHead(200, headers);
            res.end(html);
        } else {
            res.writeHead(200, headers);
            fs.createReadStream(filePath).pipe(res);
        }
    });
});

server.listen(PORT, "127.0.0.1", () => {
    console.log("WPS live translate dev server: http://127.0.0.1:" + PORT + "/");
});
