export class InvalidCallbackError extends Error {
  constructor() {
    super("Invalid callback");
    this.name = "InvalidCallbackError";
    Object.setPrototypeOf(this, InvalidCallbackError.prototype);
  }
}
