export type EditErrorCode =
  | 'read-only'
  | 'unsafe-mapping'
  | 'not-found'
  | 'invalid'
  | 'structural'
  | 'verify-failed'
  | 'unsupported';

/** Thrown when an edit cannot be translated to a safe source patch. Nothing is modified. */
export class EditError extends Error {
  constructor(public code: EditErrorCode, message: string) {
    super(message);
    this.name = 'EditError';
  }
}
