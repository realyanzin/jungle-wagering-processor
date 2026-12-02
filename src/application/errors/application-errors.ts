export class ApplicationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus: number,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class InvalidPayloadError extends ApplicationError {
  constructor(message: string) {
    super('INVALID_PAYLOAD', message, 400);
  }
}

export class WalletNotFoundError extends ApplicationError {
  constructor(walletId: string) {
    super('WALLET_NOT_FOUND', `Wallet ${walletId} not found`, 404);
  }
}

export class TransactionNotFoundError extends ApplicationError {
  constructor(identifier: string) {
    super('TRANSACTION_NOT_FOUND', `Transaction ${identifier} not found`, 404);
  }
}

export class WalletAlreadyExistsError extends ApplicationError {
  constructor(playerId: string, currency: string) {
    super(
      'WALLET_ALREADY_EXISTS',
      `Wallet already exists for player ${playerId} and currency ${currency}`,
      409,
    );
  }
}

export class IdempotencyConflictError extends ApplicationError {
  constructor(message = 'Idempotency-Key already used with a different payload') {
    super('IDEMPOTENCY_CONFLICT', message, 409);
  }
}

export class InboxPayloadConflictError extends ApplicationError {
  constructor(messageId: string) {
    super(
      'INBOX_PAYLOAD_CONFLICT',
      `Inbox message ${messageId} already received with a different payloadHash`,
      409,
    );
  }
}
