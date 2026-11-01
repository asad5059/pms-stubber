import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONTRACTS, DEFAULT_FLOWS, DEFAULT_PROFILE, DEFAULT_SETTINGS } from './defaults.js';

const HISTORY_LIMIT = 20;

// All state is plain JSON files in one folder: profiles (with tokens), contract overrides, flows, id counters.
export class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  read(name, fallback) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, `${name}.json`), 'utf8'));
    } catch {
      return structuredClone(fallback);
    }
  }

  write(name, data) {
    const file = path.join(this.dir, `${name}.json`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }

  // ---- settings and host approval
  getSettings() {
    return { ...DEFAULT_SETTINGS, ...this.read('settings', {}) };
  }

  saveSettings(settings) {
    this.write('settings', settings);
  }

  approvedHosts() {
    return this.read('approved-hosts', []);
  }

  approveHost(host) {
    const hosts = new Set(this.approvedHosts());
    hosts.add(host);
    this.write('approved-hosts', [...hosts]);
  }

  // ---- profiles
  listProfiles() {
    const { profiles } = this.read('profiles', { profiles: {} });
    return Object.entries(profiles).map(([name, p]) => ({ ...DEFAULT_PROFILE, ...p, name }));
  }

  getProfile(name) {
    const profileName = name ?? this.activeProfileName();
    return this.listProfiles().find((p) => p.name === profileName) ?? null;
  }

  saveProfile(name, profile) {
    const data = this.read('profiles', { profiles: {} });
    const { name: _ignored, ...rest } = profile;
    data.profiles[name] = rest;
    data.active ??= name;
    this.write('profiles', data);
  }

  deleteProfile(name) {
    const data = this.read('profiles', { profiles: {} });
    delete data.profiles[name];
    if (data.active === name) data.active = Object.keys(data.profiles)[0] ?? null;
    this.write('profiles', data);
  }

  activeProfileName() {
    return this.read('profiles', {}).active ?? null;
  }

  setActiveProfile(name) {
    const data = this.read('profiles', { profiles: {} });
    if (!data.profiles[name]) throw new Error(`Unknown profile "${name}"`);
    data.active = name;
    this.write('profiles', data);
  }

  // ---- contracts: a per-PMS override wins over a generic override, which wins over the built-in default
  getContract(id, pms) {
    const overrides = this.read('contracts', { overrides: {} }).overrides;
    for (const key of [`${id}@${pms}`, id]) {
      if (overrides[key]) return { ...overrides[key], key, source: 'override' };
    }
    const base = DEFAULT_CONTRACTS.find((c) => c.id === id);
    if (!base) throw new Error(`Unknown contract "${id}"`);
    return { ...structuredClone(base), key: id, source: 'default' };
  }

  listContracts(pms) {
    return DEFAULT_CONTRACTS
      .filter((c) => c.pms === '*' || c.pms === pms)
      .map((c) => this.getContract(c.id, pms));
  }

  defaultContract(id) {
    const base = DEFAULT_CONTRACTS.find((c) => c.id === id);
    return base ? structuredClone(base) : null;
  }

  saveContract(key, contract) {
    const data = this.read('contracts', { overrides: {}, history: {} });
    data.history ??= {};
    const previous = data.overrides[key] ?? this.defaultContract(key.split('@')[0]);
    data.history[key] = [{ at: new Date().toISOString(), contract: previous }, ...(data.history[key] ?? [])].slice(0, HISTORY_LIMIT);
    const { key: _k, source: _s, ...clean } = contract;
    data.overrides[key] = clean;
    this.write('contracts', data);
  }

  resetContract(key) {
    const data = this.read('contracts', { overrides: {}, history: {} });
    delete data.overrides[key];
    this.write('contracts', data);
  }

  contractHistory(key) {
    return this.read('contracts', { history: {} }).history?.[key] ?? [];
  }

  // ---- flows
  listFlows() {
    const saved = this.read('flows', { flows: {} }).flows;
    const merged = new Map(DEFAULT_FLOWS.map((f) => [f.id, structuredClone(f)]));
    for (const [id, flow] of Object.entries(saved)) merged.set(id, flow);
    return [...merged.values()];
  }

  saveFlow(flow) {
    const data = this.read('flows', { flows: {} });
    data.flows[flow.id] = flow;
    this.write('flows', data);
  }

  // ---- first-sync reference data (operatories, providers, ...), one set per profile; null until the user saves one
  getFirstSync(profileName) {
    return this.read('first-sync', { profiles: {} }).profiles[profileName] ?? null;
  }

  saveFirstSync(profileName, data) {
    const all = this.read('first-sync', { profiles: {} });
    all.profiles[profileName] = data;
    this.write('first-sync', all);
  }

  resetFirstSync(profileName) {
    const all = this.read('first-sync', { profiles: {} });
    delete all.profiles[profileName];
    this.write('first-sync', all);
  }

  // ---- id counters: simulated ids start at the profile's idBase so they do not collide with real PMS ids
  nextSeq(profileName, name, base = 9000000) {
    const counters = this.read('counters', {});
    const key = `${profileName}:${name}`;
    counters[key] = (counters[key] ?? base) + 1;
    this.write('counters', counters);
    return counters[key];
  }

  // The same record key always gets the same id, so a resent writeback is acknowledged with the id it got the first time.
  assignedId(profileName, recordKey, sequence, base = 9000000) {
    const assigned = this.read('assigned-ids', {});
    const key = `${profileName}:${recordKey}`;
    if (assigned[key] === undefined) {
      assigned[key] = this.nextSeq(profileName, sequence, base);
      this.write('assigned-ids', assigned);
    }
    return assigned[key];
  }
}
