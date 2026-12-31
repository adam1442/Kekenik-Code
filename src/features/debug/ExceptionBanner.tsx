import { askAi } from '../ai/chat/ask';
import { findLocations } from '../ai/refs/parse';
import { copyExceptionDetails } from './exporters';
import { useDebug } from './state';

export function ExceptionBanner() {
  const e = useDebug((s) => s.exception); if (!e) return null;
  const ask = (mode: 'fix' | 'explain'): void => {
    const type = e.typeName ?? e.exceptionId;
    // The first frame that names a source file.
    const [at] = findLocations(e.stackTrace ?? '');
    askAi({ mode, path: at?.path, line: at?.line, label: type, details: [`${type}: ${e.message ?? e.description ?? ''}`, e.inner ? `Inner: ${e.inner}` : '', e.stackTrace ?? ''].filter(Boolean).join('\n') });
  };
  return (
    <div className="debug-exception" role="alert">
      <div><b>{e.typeName ?? e.exceptionId}</b>{e.breakMode ? <span className="debug-dim"> · {e.breakMode}</span> : null}</div>
      {(e.message ?? e.description) && <div dir="auto" className="debug-exc-msg">{e.message ?? e.description}</div>}
      {e.inner && <div className="debug-dim" dir="auto">Inner: {e.inner}</div>}
      <button onClick={() => void copyExceptionDetails()}>Copy exception details</button>
      <button onClick={() => ask('explain')}>Explain with AI</button>
      <button onClick={() => ask('fix')}>Fix with AI</button>
    </div>
  );
}
