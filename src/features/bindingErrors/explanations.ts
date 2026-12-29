import { isCommandTarget, type BindingError, type BindingKind } from './parser';

export const KIND_TITLE: Record<BindingKind, string> = {
  'path-not-found': 'Path not found',
  'source-not-found': 'Source not found',
  'invalid-value': 'Invalid value for target',
  convert: 'Converter failed',
  'convert-back': 'ConvertBack failed',
  'update-source': 'Cannot update source',
  'get-value': 'Cannot get value',
  'type-conversion': 'Type conversion failed',
  'command-not-found': 'Command not found',
  'command-invalid': 'Not a valid command',
  other: 'Binding diagnostic',
};

const BY_KIND: Record<BindingKind, string> = {
  'path-not-found': 'The property in Path does not exist on the data item. Check the spelling/case, that it is a public property (not a field), and that the DataContext is the object you expect.',
  'source-not-found': 'WPF could not find the binding source (RelativeSource ancestor, ElementName or DataContext). Check AncestorType, the element name and that the element is in the visual tree when the binding resolves.',
  'invalid-value': 'The value produced by the binding cannot be used by the target property. Add a converter, a StringFormat or a FallbackValue, or fix the property type.',
  convert: 'A value converter threw or returned an unusable value. Open the converter and check the input types and null handling.',
  'convert-back': 'Writing the target value back to the source failed in ConvertBack / the default conversion. Check the converter, the input text format and UpdateSourceTrigger.',
  'update-source': 'The target value could not be saved to the source property. Check that the property has a public setter and the Binding Mode is not OneWay.',
  'get-value': 'Reading the source property or indexer failed (it threw, or the type does not match). Check the getter and the declared type.',
  'type-conversion': 'No default conversion exists between the two types. Use a converter or change the property type.',
  'command-not-found': 'The command named in the binding does not exist on the DataContext, so the button / menu item / key binding does nothing. Add a public ICommand property (RelayCommand, DelegateCommand, or [RelayCommand] on a method) with exactly this name, and check that the DataContext is the ViewModel you expect.',
  'command-invalid': 'The Command property needs an ICommand. A method, a string or any other type cannot be executed by WPF. Expose an ICommand property (for example with [RelayCommand] on the method) and bind to that.',
  other: 'Informational WPF binding trace. Read the message text for details.',
};

const COMMAND_PATH_NOT_FOUND = 'A Command binding failed: the command does not exist on the data item, so the control is never enabled and does nothing when invoked. Add a public ICommand property (RelayCommand, DelegateCommand, or [RelayCommand] on a method) with exactly this name, and check that the DataContext is the ViewModel you expect.';

/** Number-specific hints (numbers are internal WPF ids and are only used as a fallback; the text is the source of truth). */
const BY_NUMBER: Record<number, string> = {
  40: '40: path not found on data item — check property name, visibility (must be public) and the DataContext.',
  39: '39: path not found on a UI element source (ElementName / RelativeSource) — check the property on that element.',
  4: '4: cannot find source for binding — check RelativeSource AncestorType/AncestorLevel or the element in the visual tree.',
  5: '5: value is not valid for the target property — check the type or add a converter.',
  6: '6: converter failed to convert the value.',
  7: '7: ConvertBack could not convert the target value back to the source type.',
  8: '8: cannot save the value from target back to source — missing setter or OneWay mode.',
  17: '17: cannot get a property/indexer value from the source.',
  23: '23: cannot convert a value between the two types with the default converter.',
};

export function explain(e: Pick<BindingError, 'kind' | 'number'> & { targetProperty?: string }): string {
  if (e.kind === 'path-not-found' && isCommandTarget(e.targetProperty)) return COMMAND_PATH_NOT_FOUND;
  // Number 0 = found by the XAML analysis (no WPF trace number exists).
  if (e.number <= 0) return BY_KIND[e.kind];
  return BY_NUMBER[e.number] ?? `${e.number}: ${BY_KIND[e.kind]}`;
}

export const explainKind = (k: BindingKind): string => BY_KIND[k];

export function titleOf(e: BindingError): string {
  const tgt = e.targetElement ? `${e.targetElement}${e.targetName ? ` “${e.targetName}”` : ''}.${e.targetProperty ?? '?'}` : '';
  const missing = e.kind === 'path-not-found' || e.kind === 'command-not-found';
  const command = e.kind === 'command-not-found' || (e.kind === 'path-not-found' && isCommandTarget(e.targetProperty));
  const what = missing ? `${command ? 'Command ' : ''}“${e.failedMember ?? e.path ?? '?'}” not found${e.onType ? ` on ${e.onType}` : ''}` : e.kind === 'command-invalid' ? `Command “${e.path ?? '?'}” is not an ICommand` : KIND_TITLE[e.kind];
  return tgt ? `${what} → ${tgt}` : what;
}
