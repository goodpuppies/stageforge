import { getLogger } from "@logtape/logtape";

const log = getLogger(["stageforge", "signal"]);

export class Signal<T> {
  private resolve: ((value: T) => void) | null = null;
  private promise: Promise<T> | null = null;
  private id: symbol;

  constructor() {
    this.id = Symbol('signal');
    this.promise = new Promise((res) => {
      this.resolve = res;
    });
  }

  wait(): Promise<T> {
    return this.promise!;
  }

  trigger(value: T): void {
    if (this.resolve) {
      log.trace("signal {signalId} triggered", { signalId: this.id.toString(), value });
      this.resolve(value);
    }
  }
}