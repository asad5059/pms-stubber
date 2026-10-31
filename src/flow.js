import { renderTemplate } from './template.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Plays a flow: each step sends one contract. Ids created at the start (patient, appointment) are shared by
// every step so a visit lifecycle stays on one appointment. `timeScale` > 1 shortens the delays.
export async function runFlow({ client, store, flow, profileName, vars = {}, timeScale = 1, onStep = () => {} }) {
  const profile = client.requireProfile(profileName);
  const runVars = { ...vars };
  runVars.patient_id ??= store.nextSeq(profile.name, 'patient_id', profile.idBase);
  runVars.appointment_id ??= store.nextSeq(profile.name, 'appointment_id', profile.idBase);

  const steps = [];
  for (const [index, step] of flow.steps.entries()) {
    let result;
    try {
      const stepVars = renderTemplate(step.vars ?? {}, client.context(profile, runVars));
      result = await client.send(step.contract, { profileName: profile.name, vars: { ...runVars, ...stepVars } });
    } catch (e) {
      result = { contract: step.contract, error: e.message };
    }
    const ok = Boolean(result.response?.ok) && result.validation?.valid !== false && !result.error;
    const entry = { index, label: step.label, contract: step.contract, ok, result };
    steps.push(entry);
    onStep(entry);
    if (!ok && !flow.continueOnError) break;
    if (step.delayMs && index < flow.steps.length - 1) await sleep(step.delayMs / Math.max(timeScale, 0.01));
  }
  return { flow: flow.id, vars: runVars, ok: steps.length === flow.steps.length && steps.every((s) => s.ok), steps };
}
