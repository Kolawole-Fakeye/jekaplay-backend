// Jekaplay print helper. Runs on the counter laptop that has the USB thermal printer.
// It asks the Jekaplay server every few seconds whether a slip is waiting, prints it, and confirms.
// It does not listen on any port, so nothing else on the network can talk to it.
// Needs Node 18 or newer. No other installs.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const log = (...a) => console.log(new Date().toLocaleTimeString('en-GB'), ...a);

// ---- settings (config.json sits next to this file and is never uploaded anywhere) ----
let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
} catch (e) {
  console.error('Could not read config.json next to this file:', e.message);
  process.exit(1);
}
cfg.server = String(cfg.server || '').replace(/\/+$/, '');
if (!/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(cfg.server) || String(cfg.key || '').length < 40 || !cfg.printer) {
  console.error('config.json needs "server" (starting with https://), "key" (the 48-character key) and "printer" (the Windows printer name).');
  process.exit(1);
}

// ---- remembering what was printed, so a lost confirmation can never cause a second slip ----
const doneFile = path.join(dir, 'printed-jobs.json');
let doneIds = [];
try { doneIds = JSON.parse(fs.readFileSync(doneFile, 'utf8')); } catch { /* first run */ }
const remember = (id) => {
  doneIds = [...doneIds, id].slice(-300);
  try { fs.writeFileSync(doneFile, JSON.stringify(doneIds)); } catch { /* ignore */ }
};

// ---- sending raw bytes to the Windows printer ----
const psFile = path.join(dir, 'raw-print.ps1');
const PS = `param([string]$PrinterName, [string]$FilePath)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class RawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Ansi)]
  public class DOCINFOA {
    [MarshalAs(UnmanagedType.LPStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPStr)] public string pDataType;
  }
  [DllImport("winspool.Drv", EntryPoint="OpenPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);
  [DllImport("winspool.Drv", EntryPoint="ClosePrinter", SetLastError=true)]
  public static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="StartDocPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern bool StartDocPrinter(IntPtr hPrinter, Int32 level, [In] DOCINFOA di);
  [DllImport("winspool.Drv", EntryPoint="EndDocPrinter", SetLastError=true)]
  public static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="StartPagePrinter", SetLastError=true)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="EndPagePrinter", SetLastError=true)]
  public static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="WritePrinter", SetLastError=true)]
  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);
  public static bool SendBytes(string printerName, byte[] bytes) {
    IntPtr hPrinter = IntPtr.Zero;
    DOCINFOA di = new DOCINFOA();
    di.pDocName = "Jekaplay slip";
    di.pDataType = "RAW";
    if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) return false;
    if (!StartDocPrinter(hPrinter, 1, di)) { ClosePrinter(hPrinter); return false; }
    StartPagePrinter(hPrinter);
    IntPtr p = Marshal.AllocCoTaskMem(bytes.Length);
    Marshal.Copy(bytes, 0, p, bytes.Length);
    int written = 0;
    bool ok = WritePrinter(hPrinter, p, bytes.Length, out written);
    Marshal.FreeCoTaskMem(p);
    EndPagePrinter(hPrinter);
    EndDocPrinter(hPrinter);
    ClosePrinter(hPrinter);
    return ok;
  }
}
"@
$bytes = [System.IO.File]::ReadAllBytes($FilePath)
$ok = [RawPrinter]::SendBytes($PrinterName, $bytes)
if (-not $ok) { Write-Error "Windows could not send the slip to the printer named $PrinterName"; exit 1 }
`;
if (!cfg.dry_run) fs.writeFileSync(psFile, PS, 'utf8');

function rawPrint(buf) {
  if (cfg.dry_run) { log(`(dry run) would print ${buf.length} bytes`); return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const file = path.join(dir, 'job.bin');
    fs.writeFileSync(file, buf);
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile, '-PrinterName', cfg.printer, '-FilePath', file],
      { timeout: 30000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message).trim().slice(0, 300)));
        else resolve();
      }
    );
  });
}

// ---- talking to the Jekaplay server ----
async function api(route, body) {
  const res = await fetch(cfg.server + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.key },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 401) throw new Error('KEY_REJECTED');
  if (!res.ok) throw new Error('Server answered ' + res.status);
  return res.json();
}

// One round: returns true if there was a slip to deal with.
async function tick() {
  const r = await api('/api/print-station/claim');
  if (!r.job) return false;
  const j = r.job;
  if (doneIds.includes(j.id)) {
    // Printed earlier, but the server never heard. Just confirm; do not print again.
    await api(`/api/print-station/jobs/${j.id}/done`, { ok: true });
    log(`Order #${j.order_no} was already printed, confirmed again`);
    return true;
  }
  try {
    await rawPrint(Buffer.from(r.bytes_base64, 'base64'));
    remember(j.id);
    log(`Printed order #${j.order_no}${j.copy > 1 ? ` (copy ${j.copy})` : ''}`);
    await api(`/api/print-station/jobs/${j.id}/done`, { ok: true }).catch((e) => log('Printed, but could not tell the server yet:', e.message));
  } catch (e) {
    log('Print failed:', e.message);
    await api(`/api/print-station/jobs/${j.id}/done`, { ok: false, error: e.message }).catch(() => {});
  }
  return true;
}

async function main() {
  log(`Jekaplay print helper started. Printer: "${cfg.printer}". Server: ${cfg.server}${cfg.dry_run ? '  [DRY RUN, nothing will print]' : ''}`);
  let delay = 3000;
  for (;;) {
    try {
      const busy = await tick();
      delay = busy ? 500 : 3000;
    } catch (e) {
      if (e.message === 'KEY_REJECTED') {
        log('The server does not accept this key. Check config.json, or ask for a new key.');
        delay = 30000;
      } else {
        log('Waiting for the server:', e.message);
        delay = Math.min(delay * 2, 15000);
      }
    }
    await new Promise((r) => setTimeout(r, delay));
  }
}

main();
