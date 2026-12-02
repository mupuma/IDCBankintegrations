'use strict';

const fs = require('node:fs');
const path = require('node:path');

function startActivitySpool(deliver, intervalMs, sendHeartbeat = false) {
  const directory = path.resolve(/* turbopackIgnore: true */ process.env.REQUEST_ACTIVITY_SPOOL_DIR || '.request-activity');
  let timer;
  let stopped = false;
  let lastError = 0;

  function reportError() {
    if (Date.now() - lastError < 60000) return;
    lastError = Date.now();
    console.warn('[Request Activity] Unable to write or deliver queued activity. Check spool storage and portal connectivity.');
  }

  function record(entry) {
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const filename = path.join(directory, `${entry.timestamp}-${entry.eventId}.json`);
      fs.writeFileSync(filename + '.tmp', JSON.stringify(entry), { mode: 0o600 });
      fs.renameSync(filename + '.tmp', filename);
    } catch { reportError(); }
  }

  async function flush() {
    let delay = intervalMs;
    try {
      const files = fs.existsSync(/* turbopackIgnore: true */ directory) ? fs.readdirSync(/* turbopackIgnore: true */ directory)
        .filter(name => /^\d+-[a-f0-9-]{36}\.json$/.test(name)).sort().slice(0, 100) : [];
      const entries = files.map(name => JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ path.join(directory, name), 'utf8')));
      if (entries.length || sendHeartbeat) {
        await deliver(entries);
        for (const name of files) fs.rmSync(path.join(directory, name), { force: true });
      }
      if (files.length === 100) delay = 0;
    } catch { reportError(); }
    if (!stopped) {
      timer = setTimeout(flush, delay);
      timer.unref();
    }
  }
  void flush();
  return { record, stop() { stopped = true; clearTimeout(timer); } };
}

module.exports = { startActivitySpool };
