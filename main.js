import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

const statusEl = document.getElementById("status");
const fillEl = document.getElementById("fill");
const bootEl = document.getElementById("boot");
const patEl = document.getElementById("pat");

function status(text, pct) {
  statusEl.textContent = text;
  if (pct != null) fillEl.style.width = pct + "%";
}

// Auth choice: paste a Qoder PAT (pt-...) to use Qoder, or type "chatgpt"
// (or press Enter on an empty box) to sign in with a ChatGPT account through
// the paste-back OAuth flow.
async function getAuthChoice() {
  const saved = localStorage.getItem("qoder_pat");
  return await new Promise((resolve) => {
    patEl.style.display = "block";
    if (saved) patEl.value = saved;
    patEl.focus();
    let done = false;
    patEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !done) {
        done = true;
        const v = patEl.value.trim();
        if (v.startsWith("pt-")) {
          localStorage.setItem("qoder_pat", v);
          resolve({ mode: "qoder", pat: v });
        } else {
          resolve({ mode: "chatgpt" });
        }
      }
    });
  });
}

async function boot() {
  status("loading kernel module", 8);
  const { createKernel, wispBackend } = await import("./node_modules/unkernel/dist/web.mjs");

  status("fetching microcodex binary", 15);
  const binBytes = new Uint8Array(await (await fetch("./microcodex")).arrayBuffer());
  const caBytes = new Uint8Array(await (await fetch("./cacert.pem")).arrayBuffer());

  status("asking for auth", 20);
  const auth = await getAuthChoice();
  patEl.style.display = "none";

  status("fetching distro image", 30);
  // GitHub Pages does not serve Range requests, so the distro cannot be
  // lazy-loaded over http: fetch it whole (4MB) and hand the kernel an
  // in-memory block device instead.
  const distroBytes = new Uint8Array(await (await fetch("./alpine.erofs")).arrayBuffer());
  const distroDevice = {
    size: distroBytes.length,
    read(offset, bufs) {
      let pos = Number(offset);
      for (const b of bufs) {
        b.set(distroBytes.subarray(pos, pos + b.length));
        pos += b.length;
      }
    },
    close() {},
  };

  const savedAuth = localStorage.getItem("mc_auth_b64");

  status("booting linux (aarch64, in wasm)", 35);
  const vm = await createKernel({
    distro: distroDevice,
    net: wispBackend("wss://wisp.mercurywork.shop/"),
    mounts: {
      "/mnt/host": savedAuth
        ? { "microcodex": binBytes, "cacert.pem": caBytes, "auth.b64": new TextEncoder().encode(savedAuth) }
        : { "microcodex": binBytes, "cacert.pem": caBytes },
    },
  });

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: "ui-monospace, Consolas, monospace",
    fontSize: 14,
    theme: { background: "#0c0c0c" },
    scrollback: 5000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(document.getElementById("term"));
  fit.fit();

  status("starting microcodex", 80);

  let command;
  if (auth.mode === "qoder") {
    command = `export SSL_CERT_FILE=/mnt/host/cacert.pem QODER_PERSONAL_ACCESS_TOKEN=${auth.pat} MICROCODEX_PROVIDER=qoder; `
      + "cp /mnt/host/microcodex /tmp/mc 2>/dev/null; chmod +x /tmp/mc; exec /tmp/mc --model auto";
  } else {
    // ChatGPT sign-in. With saved credentials the page re-injects them and
    // skips the login; otherwise paste-back OAuth runs, after which the shell
    // echoes the credential file between markers for the page to store.
    command = "mkdir -p /tmp/home/.codex; export SSL_CERT_FILE=/mnt/host/cacert.pem HOME=/tmp/home; "
      + "cp /mnt/host/microcodex /tmp/mc 2>/dev/null; chmod +x /tmp/mc; "
      + (savedAuth
        ? "base64 -d /mnt/host/auth.b64 > /tmp/home/.codex/auth.json 2>/dev/null; exec /tmp/mc"
        : "/tmp/mc login --paste-back && { echo MCAUTH_BEGIN; base64 /tmp/home/.codex/auth.json; echo MCAUTH_END; exec /tmp/mc; }");
  }

  const sh = await vm.spawn("sh", ["-c", command], {
    cols: term.cols,
    rows: term.rows,
  });

  status("", 100);
  bootEl.style.display = "none";
  term.focus();

  sh.output.pipeTo(new WritableStream({
    write: (bytes) => term.write(bytes),
  })).catch(() => {});

  // Capture the credentials the guest echoes after a fresh login: scan the
  // scrollback for the markers and stash the base64 in localStorage, so the
  // next boot can skip sign-in entirely.
  let authCapture = "";
  const authTimer = setInterval(() => {
    if (localStorage.getItem("mc_auth_b64")) { clearInterval(authTimer); return; }
    const buf = term.buffer.active;
    let text = "";
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line) text += line.translateToString(true) + "\n";
    }
    const begin = text.indexOf("MCAUTH_BEGIN");
    const end = text.indexOf("MCAUTH_END");
    if (begin !== -1 && end !== -1 && end > begin) {
      const b64 = text.slice(begin + "MCAUTH_BEGIN".length, end).replace(/[^A-Za-z0-9+/=]/g, "");
      if (b64.length > 100 && b64 !== authCapture) {
        authCapture = b64;
        try {
          const decoded = atob(b64);
          if (decoded.includes("\"refresh_token\"") || decoded.includes("tokens")) {
            localStorage.setItem("mc_auth_b64", b64);
            clearInterval(authTimer);
          }
        } catch {}
      }
    }
  }, 2000);

  term.onData((data) => { sh.write(data); });
  term.onResize(({ cols, rows }) => { try { sh.resize(cols, rows); } catch {} });

  window.addEventListener("resize", () => fit.fit());

  sh.ended.then((end) => {
    term.write("\r\n\x1b[2m[microcodex exited" + (end?.code != null ? " code " + end.code : "") + " — reload to restart]\x1b[0m\r\n");
  });
}

boot().catch((e) => {
  status("boot failed: " + (e?.message ?? e), 0);
  console.error(e);
});
