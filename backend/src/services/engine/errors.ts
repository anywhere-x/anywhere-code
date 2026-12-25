/** Shared exception type without importing engine connection/configuration code into device operations. */
export class EngineNotRegisteredError extends Error {
  constructor(message = "Engine not registered: no usable product credentials") {
    super(message);
    this.name = "EngineNotRegisteredError";
  }
}
