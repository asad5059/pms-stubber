import { EventEmitter } from 'node:events';
import Ajv from 'ajv';
import { checkTarget } from './guard.js';
import { renderTemplate } from './template.js';

const ajv = new Ajv({ allErrors: true, strict: false });
const validators = new Map();

function validatorFor(schema) {
  const key = JSON.stringify(schema);
  if (!validators.has(key)) validators.set(key, ajv.compile(schema));
  return validators.get(key);
}

export function validateBody(contract, body) {
  if (!contract.schema || Object.keys(contract.schema).length === 0) return { valid: true, errors: [] };
  const validate = validatorFor(contract.schema);
  const valid = validate(body);
  return { valid, errors: valid ? [] : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`) };
}

export class Client extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
  }

  requireProfile(name) {
    const profile = this.store.getProfile(name);
    if (!profile) throw new Error('No connection profile selected');
    return profile;
  }

  guard(profile) {
    return checkTarget(profile, this.store.getSettings(), this.store.approvedHosts());
  }

  context(profile, vars = {}, extra = {}) {
    return {
      profile,
      vars,
      now: new Date(),
      seq: (name) => this.store.nextSeq(profile.name, name, profile.idBase),
      ...extra,
    };
  }

  render(contractId, { profileName, vars = {}, extra = {} } = {}) {
    const profile = this.requireProfile(profileName);
    const contract = this.store.getContract(contractId, profile.pms);
    const body = contract.template === null || contract.template === undefined
      ? null
      : renderTemplate(contract.template, this.context(profile, vars, extra));
    return { profile, contract, body, validation: body === null ? { valid: true, errors: [] } : validateBody(contract, body) };
  }

  // Sends one contract. A body that fails its schema is blocked unless `force` is set, because the web app
  // answers OK before processing and would otherwise fail silently in Celery.
  async send(contractId, { profileName, vars = {}, body, force = false, extra = {} } = {}) {
    // An explicit body is sent as given; rendering the template then would fail on context only the caller has.
    const profile = this.requireProfile(profileName);
    const contract = this.store.getContract(contractId, profile.pms);
    const payload = body === undefined ? this.render(contractId, { profileName, vars, extra }).body : body;
    const validation = payload === null ? { valid: true, errors: [] } : validateBody(contract, payload);
    const result = { contract: contractId, profile: profile.name, validation, request: { method: contract.method, path: contract.path, body: payload } };

    const target = this.guard(profile);
    if (!target.ok) return this.finish({ ...result, blocked: true, error: target.reason, needsApproval: target.needsApproval, hosts: target.hosts });
    if (!validation.valid && !force) return this.finish({ ...result, blocked: true, error: `Body does not match the contract schema: ${validation.errors.join('; ')}` });

    const url = new URL(contract.path, profile.baseUrl.endsWith('/') ? profile.baseUrl : `${profile.baseUrl}/`).toString();
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (profile.token) headers.Authorization = profile.httpAuthScheme ? `${profile.httpAuthScheme} ${profile.token}` : profile.token;

    const started = Date.now();
    try {
      const response = await fetch(url, {
        method: contract.method,
        headers,
        body: contract.method === 'GET' || payload === null ? undefined : JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });
      const text = await response.text();
      let parsed = text;
      try { parsed = JSON.parse(text); } catch { /* keep text */ }
      return this.finish({ ...result, url, response: { status: response.status, ok: response.ok, body: parsed, ms: Date.now() - started } });
    } catch (e) {
      return this.finish({ ...result, url, error: e.message });
    }
  }

  finish(result) {
    this.emit('log', { kind: 'http', at: new Date().toISOString(), ...result });
    return result;
  }
}
