export type ThemeMode = 'system' | 'light' | 'dark';
export type ThemeState = Readonly<{ mode: ThemeMode; resolved: 'light' | 'dark' }>;
export const themeStorageKey = 'qiyi.theme';
export function themeMode(value: unknown): ThemeMode {
  return value === 'light' || value === 'dark' ? value : 'system';
}
export interface ThemeEnvironment {
  read(): unknown;
  write(mode: ThemeMode): void;
  systemDark(): boolean;
  observeSystem(listener: () => void): () => void;
  observeStorage(listener: () => void): () => void;
}

// No DOM or React dependency: preferences and OS events are supplied by a host.
export class ThemeViewModel {
  private state: ThemeState;
  private readonly listeners = new Set<() => void>();
  private disconnect: (() => void) | undefined;
  constructor(private readonly environment: ThemeEnvironment) {
    this.state = this.resolve(themeMode(environment.read()));
  }
  getSnapshot = (): ThemeState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (!this.disconnect) {
      const stopSystem = this.environment.observeSystem(() => this.update(this.state.mode));
      const stopStorage = this.environment.observeStorage(() =>
        this.update(themeMode(this.environment.read())),
      );
      this.disconnect = () => {
        stopSystem();
        stopStorage();
      };
      this.update(themeMode(this.environment.read()));
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.disconnect?.();
        this.disconnect = undefined;
      }
    };
  };
  setMode = (mode: ThemeMode): void => {
    // Apply even when browser storage is unavailable (private / restricted sessions).
    try {
      this.environment.write(mode);
    } catch {
      /* The current session still works. */
    }
    this.update(mode);
  };
  private resolve(mode: ThemeMode): ThemeState {
    return {
      mode,
      resolved:
        mode === 'dark' || (mode === 'system' && this.environment.systemDark()) ? 'dark' : 'light',
    };
  }
  private update(mode: ThemeMode): void {
    const next = this.resolve(mode);
    if (next.mode === this.state.mode && next.resolved === this.state.resolved) return;
    this.state = next;
    this.listeners.forEach((listener) => listener());
  }
}
