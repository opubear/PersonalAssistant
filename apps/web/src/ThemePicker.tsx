import { Monitor, Moon, Sun } from 'lucide-react';
import { useThemeViewModel } from './viewmodels/useThemeViewModel.js';
const options = [
  { mode: 'system', label: '跟随系统', icon: Monitor },
  { mode: 'light', label: '浅色', icon: Sun },
  { mode: 'dark', label: '深色', icon: Moon },
] as const;
export function ThemePicker() {
  const { mode, setMode } = useThemeViewModel();
  return (
    <div className="theme-picker" role="group" aria-label="外观模式">
      {options.map((option) => (
        <button
          key={option.mode}
          onClick={() => setMode(option.mode)}
          aria-pressed={mode === option.mode}
          title={option.label}
        >
          <option.icon size={16} />
          <span>{option.label}</span>
        </button>
      ))}
    </div>
  );
}
