/**
 * Run a WebGPU module in headless Chrome and print what it returns.
 *
 * WHY THIS EXISTS. The Dawn lane (`npm run test:gpu`, package `webgpu`) cannot
 * load on macOS 13: every published build of dawn.node, back to 0.3.5, links
 * `_OBJC_CLASS_$_MTLLogStateDescriptor`, which is macOS 15. So on this machine
 * there is no native WebGPU for node, and without a GPU lane no AF3 kernel can
 * have the differential test AGENTS.md requires. Chrome has WebGPU on this OS
 * (Apple, metal-3, shader-f16), so the lane runs there instead.
 *
 * 🔴 PLAYWRIGHT CANNOT DRIVE THIS. Launched through Playwright - headless or
 * headed, with --enable-unsafe-webgpu, with default args dropped - Chrome
 * exposes no `navigator.gpu` at all. Chrome launched directly does. Do not
 * "simplify" this file back onto Playwright without re-checking that, because
 * the failure is silent: the page just sees an undefined `navigator.gpu` and
 * every GPU test skips rather than fails.
 *
 * The entry module must export `main(device, args)` and return something
 * JSON-serialisable. It is fetched over http rather than file://, so its
 * relative imports into src/ resolve exactly as they do on the served page.
 *
 *     node tools/gpu-chrome.mjs tools/gpu/bench-triangle.js --lengths=300,600
 */
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
// 🔴 THE BROWSER IS NOT ALWAYS AT THE MAC PATH. This was a hard-coded
// /Applications path, which makes every GPU tool in this repository - the
// benches, the probes, the differential checkers - unrunnable anywhere but a
// Mac. LOCALFOLD_CHROME overrides it; otherwise it is the Mac bundle on darwin
// and `google-chrome` on the PATH elsewhere.
const CHROME = process.env.LOCALFOLD_CHROME
  ?? (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "google-chrome");

// 🔴 THE SAME HARNESS, ON A PHONE. `LOCALFOLD_GPU_ANDROID=1` runs the module in
// Chrome on a USB-attached Android device instead of locally, and it needs no
// remote-debugging protocol at all: everything here is already one HTTP origin
// - the runner page, every ES module under src/, the weight shards and the
// POST that carries the result back - so `adb reverse` pointing the phone's
// 127.0.0.1 at this server is the whole of the port.
//
// It matters because PRIORS has two entries. Every other GPU in the world takes
// DEFAULT_TUNING, which costs 1.5x on AF2 and ESMFold2 (see --no-prior), and
// the device class most users actually hold has never run a kernel from this
// repository.
const ANDROID = process.env.LOCALFOLD_GPU_ANDROID === "1";
const ADB = process.env.LOCALFOLD_ADB
  ?? `${process.env.HOME}/Library/Android/sdk/platform-tools/adb`;
// 🔴 A FIXED PORT, BECAUSE THE INTENT HAS TO NAME IT. The desktop path listens
// on 0 and lets the OS choose, which is right when the launcher is this same
// process; `adb reverse` has to be told a number before Chrome is started.
const ANDROID_PORT = Number(process.env.LOCALFOLD_GPU_PORT ?? 8974);
const SERIAL = process.env.LOCALFOLD_ANDROID_SERIAL;

/** adb, with the serial if one was named, failing loudly. */
function adb(...argv) {
  const result = spawnSync(ADB, [...(SERIAL ? ["-s", SERIAL] : []), ...argv],
                           { encoding: "utf8" });
  if (result.error) throw new Error(`${ADB}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`adb ${argv.join(" ")} failed (${result.status}): `
      + `${(result.stderr || result.stdout || "").trim()}`);
  }
  return result.stdout;
}

// 🔴 AND ON LINUX/NVIDIA THE DEFAULTS GET YOU SwiftShader, SILENTLY. Chrome
// answers `requestAdapter` with its software fallback and the page runs - at
// about 1/1000 of the device - so a bench that has not checked
// `adapter.info.vendor` is measuring a CPU. Four things are needed together
// and the discovery order was: `--enable-features=Vulkan --use-vulkan=native`
// to bring up Dawn's Vulkan backend at all; a Vulkan LOADER new enough to know
// `VK_EXT_surface_maintenance1` (Ubuntu 22.04's 1.3.204 predates the extension
// and `vkCreateInstance` fails -7, VK_ERROR_EXTENSION_NOT_PRESENT); and then -
// the one that costs the most time to find - NO `--headless=new`, because
// headless Chrome demands `VK_EXT_headless_surface`, which the NVIDIA driver
// does not implement and Mesa's llvmpipe does. So it runs HEADFUL against an
// X server, which on a GPU box means Xvfb. `LOCALFOLD_HEADLESS=1` forces the
// headless flag back on for a machine whose driver does have that extension.
// The same harness in Firefox: `LOCALFOLD_GPU_FIREFOX=1` (LOCALFOLD_FIREFOX names the binary). Its WebGPU is wgpu and
// naga, another validator and WGSL compiler (LocalFold docs/FIREFOX.md). A visible window, a fresh profile, no flags.
const FIREFOX = process.env.LOCALFOLD_GPU_FIREFOX === "1"
  ? (process.env.LOCALFOLD_FIREFOX ?? (process.platform === "darwin"
    ? "/Applications/Firefox.app/Contents/MacOS/firefox" : "firefox"))
  : null;
const LINUX_HEADLESS = process.env.LOCALFOLD_HEADLESS === "1";
//
// 🔴 AND `shader-f16` IS OFF ON EVERY NVIDIA GPU UNTIL A DAWN TOGGLE SAYS
// OTHERWISE. This is not the driver and not the hardware. Dawn's
// PhysicalDeviceVk.cpp passes this device on all four of its stated
// conditions - `VK_KHR_shader_float16_int8`, `shaderFloat16`, `shaderInt16`
// and `storageBuffer16BitAccess` are all true here, checked against the exact
// structs it reads - and then refuses anyway, a few hundred lines further
// down, in a second gate nothing in the first hints at:
//
//     // TODO(crbug.com/42251215): Investigate f16 CTS test failures ...
//     if (gpu_info::IsNvidia(mVendorId) &&
//         !toggles.IsEnabled(Toggle::VulkanEnableF16OnNvidia)) { ... }
//
// So it is a policy block on the whole vendor pending a CTS investigation,
// and `vulkan_enable_f16_on_nvidia` lifts it. With the toggle this adapter
// advertises 24 features instead of 23 and the whole f16 path in src/ - which
// is most of this repository's fast path - switches back on. It carries
// Dawn's own caveat: they turned it off because f16 CTS tests were failing.
// docs/A100.md records what this repository's differential checkers say
// about that, which is the only evidence here that bears on it.
//
// 🔴 AND TWO OF THESE ARE DEVELOPER FLAGS A USER'S CHROME DOES NOT HAVE, WHICH
// MAKES EVERY NUMBER TAKEN HERE A CONFIGURATION AND NOT A DELIVERY. Measured on
// this card, Chrome 152, by asking the adapter with each flag removed:
//
//   both flags                     shader-f16 YES  subgroup-matrix YES  25 features
//   without the dawn f16 toggle    shader-f16 NO   subgroup-matrix YES  24
//   without --enable-unsafe-webgpu shader-f16 YES  subgroup-matrix NO   20
//   without either                 shader-f16 NO   subgroup-matrix NO   19
//
// So on an NVIDIA GPU a stock Chrome gives this port neither its f16 storage
// nor its matrix units. `LOCALFOLD_STOCK_FLAGS=1` drops both, which is how to
// ask what a visitor actually gets rather than what this box can be made to do.
// tools/cdp.py carries the same two flags, so the PAGE numbers are no different.
const STOCK_FLAGS = process.env.LOCALFOLD_STOCK_FLAGS === "1";
// RFD4P_NO_SUBGROUPS=1 requests the device without `subgroups` (and `subgroup-size-control`), as Safari on an iPad
// gives it: `enable subgroups;` then fails to compile here as it does there.
const NO_SUBGROUPS = process.env.RFD4P_NO_SUBGROUPS === "1";
// LOCALFOLD_SWIFTSHADER=1 asks for WebGPU on the CPU on purpose - a machine
// with no GPU driver, such as a Colab TPU VM. Chrome gives WebGPU SwiftShader
// only when told to; pair it with --allow-software.
const SWIFTSHADER = process.env.LOCALFOLD_SWIFTSHADER === "1";
const PLATFORM_FLAGS = SWIFTSHADER
  ? ["--no-sandbox", "--use-webgpu-adapter=swiftshader", "--enable-unsafe-swiftshader",
     "--use-angle=swiftshader"]
  : process.platform === "linux"
  ? ["--use-angle=vulkan", "--enable-features=Vulkan", "--use-vulkan=native",
     "--ignore-gpu-blocklist", "--no-sandbox",
     // 🔴 WITHOUT THIS A DISPLAY-LESS BOX BENCHES THE CPU AND SAYS SO ONLY IN
     // ONE LINE OF ADAPTER PRINT. A surface is a thing you present TO, and a
     // Colab container has no display - so Vulkan init fails and Chrome falls
     // back to SwiftShader: `google / swiftshader`, and an occupancy sweep
     // that reads 4 workgroups because the times are exactly linear in the
     // work. The Colab broker's own browser passed it when it had one; this
     // launcher did not, because the A100 box it was written for runs HEADED.
     //
     // ON NO DISPLAY, NOT ON LINUX, because that is the actual condition and
     // the A100 box cannot be reached from here to check that the flag is
     // harmless with a surface present. (tools/cdp.py keys its own
     // headed/headless choice on LOCALFOLD_HEADLESS, not on DISPLAY - it is
     // told which it is; this launcher has to look.)
     ...(process.env.DISPLAY ? [] : ["--disable-vulkan-surface"]),
     ...(STOCK_FLAGS ? [] : ["--enable-dawn-features=vulkan_enable_f16_on_nvidia"])]
  : [];
const TYPES = {
  ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".css": "text/css",
  ".json": "application/json", ".wgsl": "text/plain", ".bin": "application/octet-stream",
};

const [entry, ...args] = process.argv.slice(2);
if (entry === undefined) {
  console.error("usage: node tools/gpu-chrome.mjs <module.js> [args...]");
  process.exit(2);
}

/**
 * The page. It owns the device so the entry module does not have to, and it
 * reports failures as results rather than letting them vanish into a headless
 * console nobody reads.
 */
function runnerPage(modulePath, moduleArgs) {
  return `<!doctype html><meta charset="utf-8"><title>gpu-chrome</title><body>
<script type="module">
// fetch rather than sendBeacon: a beacon is capped near 64 kB and fails
// silently past it, which would turn a large result into a hang.
const post = (body) => fetch("/__result", { method: "POST", body: JSON.stringify(body) });
const logs = [];
for (const level of ["log", "warn", "error"]) {
  const original = console[level].bind(console);
  console[level] = (...parts) => {
    logs.push(parts.map((part) => typeof part === "string" ? part : JSON.stringify(part)).join(" "));
    original(...parts);
  };
}
try {
  if (!navigator.gpu) throw new Error("no navigator.gpu: Chrome was launched without WebGPU");
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (adapter === null) throw new Error("no WebGPU adapter");
  const { requestWebGpuDevice } = await import("/js/fold/rfd4p/index.js");
  const { device } = await requestWebGpuDevice(${NO_SUBGROUPS ? '{ exclude: ["subgroups", "subgroup-size-control"] }' : ""});
  device.addEventListener("uncapturederror", (event) => {
    post({ ok: false, error: "uncaptured: " + event.error.message, logs });
  });
  const module = await import(${JSON.stringify(modulePath)});
  if (typeof module.main !== "function") throw new Error("module exports no main(device, args)");
  const value = await module.main(device, ${JSON.stringify(moduleArgs)});
  await post({ ok: true, value, logs, adapter: {
    vendor: adapter.info?.vendor, architecture: adapter.info?.architecture,
    description: adapter.info?.description, features: [...device.features],
  } });
} catch (error) {
  await post({ ok: false, error: error && error.stack ? error.stack : String(error), logs });
}
</script>`;
}

async function main() {
  const modulePath = "/" + relative(ROOT, resolve(entry)).split("\\").join("/");
  const page = runnerPage(modulePath, args);

  let settle;
  const finished = new Promise((res) => { settle = res; });

  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/__result" && request.method === "POST") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        response.writeHead(204).end();
        try { settle(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch (error) { settle({ ok: false, error: `unparseable result: ${error.message}` }); }
      });
      return;
    }
    if (url.pathname === "/__runner") {
      response.writeHead(200, { "content-type": "text/html" }).end(page);
      return;
    }
    // ...everything else is the repo, so the entry module's imports resolve.
    const target = join(ROOT, decodeURIComponent(url.pathname));
    if (!target.startsWith(ROOT)) { response.writeHead(403).end(); return; }
    stat(target).then((info) => {
      if (!info.isFile()) throw new Error("not a file");
      response.writeHead(200, {
        "content-type": TYPES[extname(target)] ?? "application/octet-stream",
        "content-length": info.size,
        // 🔴 NO-STORE, BECAUSE THE ANDROID PATH REUSES THE USER'S OWN CHROME
        // PROFILE. The desktop path gets a fresh user-data-dir every run and so
        // could never see this, but on the phone a second run would be served
        // yesterday's src/ out of the HTTP cache and the change would look like
        // it had not landed - which is the trap CLAUDE.md records costing three
        // sessions on the page. Costs the desktop nothing: its cache is empty.
        "cache-control": "no-store",
      });
      createReadStream(target).pipe(response);
    }).catch(() => response.writeHead(404).end("not found"));
  });

  await new Promise((res) => server.listen(ANDROID ? ANDROID_PORT : 0, "127.0.0.1", res));
  const port = server.address().port;

  // 🔴 A FRESH PROFILE EVERY RUN. Chrome refuses a second headless instance on
  // a profile already in use, so a shared one would make two concurrent tests
  // fail in a way that looks like a GPU error.
  //
  // The phone gets neither: its Chrome is the user's own, with the user's
  // profile, and nothing here may take it away from them. That is also why the
  // server sends no-store above.
  const profile = ANDROID ? null
    : join(process.env.TMPDIR ?? "/tmp", `gpu-chrome-${process.pid}-${Date.now()}`);
  if (FIREFOX !== null) {
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "user.js"), [
      "browser.shell.checkDefaultBrowser=false", "browser.aboutwelcome.enabled=false", "app.update.enabled=false",
      "datareporting.policy.dataSubmissionEnabled=false", "toolkit.telemetry.reportingpolicy.firstRun=false",
      "browser.sessionstore.resume_from_crash=false", "dom.min_background_timeout_value=4",
    ].map((line) => { const [key, value] = line.split("="); return `user_pref("${key}", ${value});`; }).join("\n") + "\n");
  }
  const chrome = ANDROID ? null : FIREFOX !== null
    ? spawn(FIREFOX, ["-profile", profile, "-no-remote", "-new-instance", `http://127.0.0.1:${port}/__runner`],
      { stdio: ["ignore", "ignore", "pipe"] })
    : spawn(CHROME, [
    // LOCALFOLD_HEADED=1 opens a real window on macOS too: headless Chrome tolerates
    // command buffers that a visible one kills as a GPU hang (js/docs/RFD4P-SPEED.md rule 4).
    ...((process.platform === "linux" && !LINUX_HEADLESS) || process.env.LOCALFOLD_HEADED === "1" ? [] : ["--headless=new"]),
    ...(STOCK_FLAGS ? [] : ["--enable-unsafe-webgpu"]), "--disable-gpu-sandbox",
    ...PLATFORM_FLAGS,
    // performance.memory rounds to 100 KiB without this, which is too coarse to
    // see a tensor cache being dropped. It affects nothing else.
    "--enable-precise-memory-info",
    // ...and a collection has to be requestable, or a heap reading counts
    // whatever garbage has not been swept yet and cannot see a cache dropped.
    "--js-flags=--expose-gc",
    // 🔴 AND THE GPU CLOCK IS ROUNDED THE SAME WAY, HARDER. Dawn quantises
    // every `timestamp-query` result so a page cannot use it as a fine timer,
    // and the grid is 65536 ns - not the 100 us usually quoted. Measured on a
    // T4, 64 dispatches of a ~10.5 us compute pass: quantised, the gcd of the
    // deltas is 65536 and 63 of the 64 read ZERO; unquantised the gcd is 32 ns
    // and they spread 10240-13600. So every kernel in tools/gpu/ faster than
    // ~65 us was being swept against noise. Unlike the two flags above this
    // changes no CAPABILITY - it is the resolution of the clock we read, not
    // anything the GPU does - so it is not gated on STOCK_FLAGS: a visitor's
    // timestamps are quantised and a visitor takes none. Reported by Milot.
    "--disable-dawn-features=timestamp_quantization",
    "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`,
    `http://127.0.0.1:${port}/__runner`,
  ], { stdio: ["ignore", "ignore", "pipe"] });

  const stderr = [];
  if (chrome !== null) {
    chrome.stderr.on("data", (chunk) => stderr.push(chunk.toString("utf8")));
    chrome.on("exit", (code) => {
      settle({ ok: false, error: `Chrome exited (${code}) before reporting\n${stderr.join("")}` });
    });
  } else {
    // 🔴 THE REVERSE TUNNEL BEFORE THE INTENT, or the page loads against
    // nothing and Chrome shows its own offline error - which reaches this
    // process as a timeout naming no cause at all.
    adb("reverse", `tcp:${port}`, `tcp:${port}`);
    // 🔴 AND THE SCREEN HAS TO STAY ON. Android throttles and then suspends a
    // backgrounded tab; a fold that takes minutes will simply stop, and the
    // result POST never comes. This is the phone's own setting and it is left
    // as it was found - see the teardown.
    adb("shell", "svc", "power", "stayon", "usb");
    adb("shell", "am", "start", "-a", "android.intent.action.VIEW",
        "-n", "com.android.chrome/com.google.android.apps.chrome.Main",
        "-d", `http://127.0.0.1:${port}/__runner`);
  }

  const timeoutMs = Number(process.env.LOCALFOLD_GPU_TIMEOUT_MS ?? 600_000);
  const timer = setTimeout(() => {
    settle({ ok: false, error: `timed out after ${timeoutMs} ms\n${stderr.join("")}` });
  }, timeoutMs);

  const result = await finished;
  clearTimeout(timer);
  if (chrome !== null) {
    chrome.removeAllListeners("exit");
    chrome.kill("SIGKILL");
  } else {
    // Best effort, all of it: a failed run must still print WHY it failed
    // rather than an adb error raised while tidying up after it.
    for (const argv of [["shell", "am", "force-stop", "com.android.chrome"],
                        ["shell", "svc", "power", "stayon", "false"],
                        ["reverse", "--remove", `tcp:${port}`]]) {
      try { adb(...argv); } catch { /* best effort */ }
    }
  }
  server.close();

  // 🔴 AND THEN DELETE THE PROFILE, WHICH THIS DID NOT DO FOR A YEAR. A fresh
  // user-data-dir per run is right; leaving it behind is not. Each is 3 MiB to
  // 2.5 GiB depending on how much the run cached, and they accumulate silently
  // in TMPDIR because macOS only sweeps files untouched for three days and a
  // busy week never lets them go cold. This machine reached 1265 of them and
  // 428 GB - a full disk, which surfaces as git failing to write its index and
  // every redirection producing an empty file, naming nothing.
  //
  // rmSync after the kill, not before: Chrome writes on the way out.
  if (profile !== null) {
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  // 🔴 THE ADAPTER IS PRINTED BECAUSE A NUMBER WITHOUT ONE CANNOT BE COMPARED.
  // This harness has always COLLECTED `adapter.info` and always thrown it away,
  // so every figure any gate here has ever produced was machine-anonymous -
  // which is exactly why "a checksum does not travel between machines" had to
  // live in CLAUDE.md as a warning instead of in the output as a fact. It is
  // one line, it is filtered by every consumer's `grep -v '^\[gpu-chrome\]'`,
  // and `tools/gate-baseline.json` keys on it.
  if (result.adapter !== undefined) {
    const { vendor, architecture, description } = result.adapter;
    console.log(`[gpu-chrome] adapter: ${[vendor, architecture, description]
      .filter((part) => part !== undefined && part !== "").join(" / ") || "unidentified"}`);
  }
  // A SOFTWARE ADAPTER IS NOT A SLOW GPU, IT IS A DIFFERENT MACHINE, AND THE
  // LINE ABOVE IS TOO QUIET TO SAY SO. A display-less box that cannot bring
  // Vulkan up falls back to SwiftShader and every bench then reports the CPU:
  // plausible-looking milliseconds, no shader-f16, no matrix units, and an
  // occupancy sweep that reads 4 workgroups because the times are exactly
  // linear in the work. That cost a session before the flag above was found.
  // Refused by default rather than warned about - a warning scrolls past, and
  // the repo's own rule is that a fallback swapping in different hardware
  // hides the bug. --allow-software is for measuring SwiftShader deliberately.
  const software = result.adapter?.vendor === "google"
    || result.adapter?.architecture === "swiftshader";
  if (software && !args.includes("--allow-software")) {
    console.error("[gpu-chrome] refusing to bench a SOFTWARE adapter ("
      + [result.adapter?.vendor, result.adapter?.architecture].filter(Boolean).join(" / ")
      + "). On Linux this is usually Vulkan failing to start: a container with no"
      + " display needs --disable-vulkan-surface, and a mismatch between the"
      + " kernel driver (nvidia-smi) and libGLX_nvidia will do it too."
      + " Pass --allow-software to measure this on purpose.");
    process.exit(2);
  }
  for (const line of result.logs ?? []) console.log(line);
  if (!result.ok) {
    console.error(result.error);
    process.exit(1);
  }
  if (result.value !== undefined && result.value !== null) {
    console.log(typeof result.value === "string" ? result.value
      : JSON.stringify(result.value, null, 2));
  }
}

await main();
