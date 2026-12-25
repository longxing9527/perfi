export class BadFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadFileError';
  }
}
