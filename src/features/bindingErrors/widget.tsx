import { StatusText } from '@/shell/StatusBar';
import { useLayout } from '@/state/layout.store';
import { useBindingErrors } from './store';

/** Live count of binding problems (errors of the running session + problems found in the XAML); hidden when there are none. */
export function BindingErrorsWidget() {
  const live = useBindingErrors((s) => s.liveCount);
  const found = useBindingErrors((s) => s.staticCount);
  const n = live + found;
  if (n <= 0) return null;
  const parts = [found ? `${found} found in XAML` : '', live ? `${live} from the running app` : ''].filter(Boolean).join(', ');
  return (
    <StatusText tooltip={`WPF binding problems (${parts}) — click to open the Binding Errors window`} onClick={() => useLayout.getState().showToolWindow('bindingErrors')}>
      ⚠ {n} binding {n === 1 ? 'error' : 'errors'}
    </StatusText>
  );
}
