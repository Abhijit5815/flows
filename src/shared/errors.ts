// Every error Flows raises on purpose, so callers can tell them apart without matching message text.
export class FlowsError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ConfigError extends FlowsError {}
