// Loaded only into the spawned proof API process, before its normal entrypoint.
const NativeDate = globalThis.Date;
let timestamp = Number(process.env.DROPVAULT_PROOF_CLOCK_MS);
if (!Number.isFinite(timestamp)) throw new Error('Invalid initial proof clock.');

function ProofDate(...args) {
  if (!new.target) return new NativeDate(timestamp).toString();
  return Reflect.construct(NativeDate, args.length ? args : [timestamp], new.target);
}
Object.setPrototypeOf(ProofDate, NativeDate);
ProofDate.prototype = new NativeDate(NaN);
Object.defineProperty(ProofDate.prototype, 'constructor', { value: ProofDate, writable: true, configurable: true });
ProofDate.now = () => timestamp;
globalThis.Date = ProofDate;

process.on('message', message => {
  if (message?.type !== 'dropvault-proof-clock-set') return;
  if (!Number.isFinite(message.timestamp)) return;
  timestamp = message.timestamp;
  process.send?.({ type: 'dropvault-proof-clock-set', id: message.id, timestamp });
});
process.send?.({ type: 'dropvault-proof-clock-ready' });
