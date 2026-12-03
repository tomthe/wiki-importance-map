// Prefix search against the packed shards built by pipeline/build_search.py.
//
// Three range requests at most, and usually one. The root file says where each
// first character's directory lives; the directory says where each of that
// letter's shards lives; the shard is a gzipped list of entries. Directories
// are cached, so after the first "b" every b-query is a single request for a
// few kilobytes.
//
// The index only holds items above an importance floor (see build_search.py),
// so a search that finds nothing usually means the thing is too obscure to be
// worth a row rather than that the query was wrong - which is what the status
// line says.

import { Pack } from "./pack.js";
import { maybeGunzip } from "./decode.js";

const MAX_RESULTS = 12;

const decoder = new TextDecoder("utf-8");

/** Must match normalise() in pipeline/build_search.py. */
export function normalise(text) {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // combining marks left by NFKD
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .trim();
}

/** uint32 count, uint32 prefixOff[count+1], uint32 length[count], utf8 names. */
export function decodeDirectory(buffer, base) {
  const count = new Uint32Array(buffer, 0, 1)[0];
  const nameOff = new Uint32Array(buffer, 4, count + 1);
  const lengths = new Uint32Array(buffer, 4 + 4 * (count + 1), count);
  const names = new Uint8Array(buffer, 4 + 4 * (count + 1) + 4 * count);
  const map = new Map();
  let running = base;
  for (let i = 0; i < count; i++) {
    map.set(decoder.decode(names.subarray(nameOff[i], nameOff[i + 1])), [
      running,
      lengths[i],
    ]);
    running += lengths[i];
  }
  return map;
}

export class Search {
  constructor({ baseUrl, root, categories, countries, input, results, onPick }) {
    this.pack = new Pack({ baseUrl, info: root.pack });
    this.letters = root.letters ?? {};
    this.rare = root.rare ?? null;
    this.minScore = root.minScore ?? 0;
    this.categories = categories;
    this.countries = countries ?? [];
    this.input = input;
    this.results = results;
    this.onPick = onPick;
    this.directories = new Map(); // letter -> Promise<Map>
    this.shards = new Map();      // "off:len" -> Promise<entries>
    this.token = 0;
    this.active = -1;
    this.current = [];
    // The input and its list are a combobox; say so, so a screen reader
    // announces that results appeared and which one the arrow keys are on.
    if (!results.id) results.id = "results";
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", results.id);
    input.setAttribute("aria-expanded", "false");
    this.wire();
  }

  wire() {
    let timer = null;
    this.input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => this.run(this.input.value), 120);
    });
    // Coming back to a box that still has a query in it brings its results
    // back, instead of making the user retype a letter to see them again.
    this.input.addEventListener("focus", () => {
      if (this.input.value && !this.current.length) this.run(this.input.value);
    });
    this.input.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        this.active = Math.max(
          0,
          Math.min(this.current.length - 1, this.active + step)
        );
        this.paint();
      } else if (event.key === "Enter") {
        const pick = this.current[Math.max(this.active, 0)];
        if (pick) this.choose(pick);
      } else if (event.key === "Escape") {
        this.close();
        this.input.blur();
      }
    });
    document.addEventListener("click", (event) => {
      if (!this.results.contains(event.target) && event.target !== this.input) {
        this.close();
      }
    });
  }

  /** prefix -> [offset, length], for every shard under one first character. */
  directoryFor(letter) {
    const known = Object.prototype.hasOwnProperty.call(this.letters, letter);
    const key = known ? letter : this.rare;
    if (key === null || !Object.prototype.hasOwnProperty.call(this.letters, key)) {
      return Promise.resolve(null);
    }
    if (!this.directories.has(key)) {
      const [base, offset, length] = this.letters[key];
      this.directories.set(
        key,
        this.pack
          .read(offset, length)
          .then(maybeGunzip)
          .then((buffer) => decodeDirectory(buffer, base))
          .catch((err) => {
            // Not cached: a request that failed once is not an answer, and
            // keeping it would make this letter find nothing until reload.
            console.warn("search directory failed", err);
            this.directories.delete(key);
            return null;
          })
      );
    }
    return this.directories.get(key);
  }

  async shardFor(query) {
    // By code point, the way build_search.py slices its prefixes. A string
    // index would cut a character outside the BMP - some CJK, most historic
    // scripts - in half, and half a character matches no shard.
    const chars = Array.from(query);
    const directory = await this.directoryFor(chars[0]);
    if (!directory) return [];
    for (const level of [3, 2, 1]) {
      if (chars.length < level) continue;
      const where = directory.get(chars.slice(0, level).join(""));
      if (!where) continue;
      const key = `${where[0]}:${where[1]}`;
      if (!this.shards.has(key)) {
        this.shards.set(
          key,
          this.pack
            .read(where[0], where[1])
            .then(maybeGunzip)
            .then((buffer) => JSON.parse(decoder.decode(new Uint8Array(buffer))))
            .catch((err) => {
              console.warn("search shard failed", err);
              this.shards.delete(key);
              return [];
            })
        );
      }
      return await this.shards.get(key);
    }
    return [];
  }

  async run(raw) {
    const query = normalise(raw);
    // Before the early return, not after it: clearing the box has to cancel a
    // lookup that is still in flight, or its results open under an empty input.
    const token = ++this.token;
    if (query.length < 1) return this.close();
    const entries = await this.shardFor(query);
    if (token !== this.token) return; // a later keystroke already won

    const scored = [];
    for (const entry of entries) {
      const name = normalise(entry[0]);
      let rank;
      if (name.startsWith(query)) rank = 0;
      else if (name.split(" ").some((w) => w.startsWith(query))) rank = 1;
      else if (name.includes(query)) rank = 2;
      else continue;
      scored.push({ entry, rank });
    }
    scored.sort((a, b) => a.rank - b.rank || b.entry[4] - a.entry[4]);
    this.current = scored.slice(0, MAX_RESULTS).map((s) => s.entry);
    this.active = this.current.length ? 0 : -1;
    this.paint();
  }

  paint() {
    this.results.textContent = "";
    if (!this.current.length) return this.close();
    this.current.forEach((entry, i) => {
      const [name, , , , , cat, country, where] = entry;
      const row = document.createElement("div");
      row.className = "result";
      row.id = `${this.results.id}-${i}`;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(i === this.active));

      const swatch = document.createElement("span");
      swatch.className = "swatch";
      swatch.style.background = this.categories.style?.palette?.[cat] ?? "transparent";

      const label = document.createElement("span");
      label.className = "name";
      label.textContent = name;

      const kind = document.createElement("span");
      kind.className = "cat";
      // Two Springfields look identical without the country - and four hundred
      // "Hotel Central"s without the town, which is what `where` is, when set.
      kind.textContent =
        where ?? this.countries[country] ?? this.categories.categories[cat]?.name ?? "";

      row.append(swatch, label, kind);
      row.addEventListener("mousedown", (event) => {
        event.preventDefault();
        this.choose(entry);
      });
      this.results.append(row);
    });
    this.results.classList.add("open");
    this.input.setAttribute("aria-expanded", "true");
    // The list is taller than its box, so the row the arrow keys are on can be
    // below the fold - and the list was just rebuilt, which scrolled it back
    // to the top. Scrolled by hand rather than with scrollIntoView, which is
    // free to scroll every ancestor too and would shift the whole page.
    const active = this.results.children[this.active];
    if (active) {
      this.input.setAttribute("aria-activedescendant", active.id);
      const box = this.results;
      const top = active.offsetTop;
      const bottom = top + active.offsetHeight;
      if (top < box.scrollTop) box.scrollTop = top;
      else if (bottom > box.scrollTop + box.clientHeight) {
        box.scrollTop = bottom - box.clientHeight;
      }
    } else {
      this.input.removeAttribute("aria-activedescendant");
    }
  }

  choose(entry) {
    const [name, lon, lat, qid, score, cat] = entry;
    this.close();
    this.input.value = name;
    this.onPick({ name, lon, lat, qid, score, cat });
  }

  close() {
    this.results.classList.remove("open");
    this.input.setAttribute("aria-expanded", "false");
    this.input.removeAttribute("aria-activedescendant");
    this.results.textContent = "";
    this.current = [];
    this.active = -1;
  }
}
