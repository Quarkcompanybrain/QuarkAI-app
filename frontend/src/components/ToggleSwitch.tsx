export function ToggleSwitch({
  checked,
  disabled = false,
  onToggle,
  label,
}: {
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={`relative h-6 w-10 shrink-0 rounded-full p-0.5 transition-colors focus-visible:ring-1 focus-visible:ring-magenta-300 focus-visible:ring-offset-1 ${
        checked ? 'bg-magenta-500' : 'bg-neutral-200'
      } ${disabled ? 'cursor-not-allowed opacity-40' : ''}`}
    >
      <span className={`block h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${checked ? 'translate-x-4' : 'translate-x-0'}`} />
    </button>
  );
}
