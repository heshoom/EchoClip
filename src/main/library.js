'use strict';

const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const pad = (n) => String(n).padStart(2, '0');

/** Strips characters Windows doesn't allow in file names. */
function sanitizeName(name) {
  return String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim()
    .slice(0, 120);
}

class Library {
  constructor() {
    this.file = path.join(app.getPath('userData'), 'library.json');
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.clips = Array.isArray(parsed) ? parsed.filter((c) => c && c.id && c.file) : [];
    } catch {
      this.clips = [];
    }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(this.clips));
    fs.renameSync(tmp, this.file);
  }

  /** The shape the renderer sees: adds a playable URL and whether the file still exists. */
  view(clip) {
    return {
      ...clip,
      url: pathToFileURL(clip.file).href,
      missing: !fs.existsSync(clip.file),
    };
  }

  list() {
    // Pinned clips stay at the top; within each group, newest first.
    return [...this.clips]
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.createdAt - a.createdAt)
      .map((c) => this.view(c));
  }

  get(id) {
    const clip = this.clips.find((c) => c.id === id);
    if (!clip) throw new Error('That clip is no longer in the library');
    return clip;
  }

  /** Picks a file path in `dir` that doesn't exist yet, named after the current time. */
  newClipPath(dir, ext) {
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date();
    const stamp =
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
    return this.uniquePath(dir, `Clip ${stamp}`, ext);
  }

  /**
   * Returns { name, file } for a file in `dir` that doesn't exist yet, adding
   * " (2)", " (3)"... to `baseName` if needed. Names are unique regardless of
   * extension, so two clips never look identical in the list.
   */
  uniquePath(dir, baseName, ext) {
    const taken = new Set(fs.readdirSync(dir).map((f) => path.parse(f).name.toLowerCase()));
    let name = baseName;
    for (let n = 2; taken.has(name.toLowerCase()); n++) {
      name = `${baseName} (${n})`;
    }
    return { name, file: path.join(dir, `${name}.${ext}`) };
  }

  add(clip) {
    this.clips.push(clip);
    this.save();
    return this.view(clip);
  }

  update(id, patch) {
    const clip = this.get(id);
    Object.assign(clip, patch);
    this.save();
    return this.view(clip);
  }

  /** Renames the clip and its file on disk. */
  rename(id, rawName) {
    const clip = this.get(id);
    const name = sanitizeName(rawName);
    if (!name) throw new Error('Enter a name for the clip');
    if (name === clip.name) return this.view(clip);

    const target = path.join(path.dirname(clip.file), `${name}${path.extname(clip.file)}`);
    const onlyCaseChanged = target.toLowerCase() === clip.file.toLowerCase();
    if (!onlyCaseChanged && fs.existsSync(target)) {
      throw new Error('A file with that name already exists');
    }
    if (fs.existsSync(clip.file)) fs.renameSync(clip.file, target);
    clip.name = name;
    clip.file = target;
    this.save();
    return this.view(clip);
  }

  remove(id) {
    this.clips = this.clips.filter((c) => c.id !== id);
    this.save();
  }

  /** Pins or unpins a clip. Pinned clips sort to the top of the list. */
  setPinned(id, pinned) {
    return this.update(id, { pinned: Boolean(pinned) });
  }
}

module.exports = { Library, sanitizeName };
