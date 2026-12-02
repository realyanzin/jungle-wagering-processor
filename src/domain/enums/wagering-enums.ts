export enum WagerTransactionKind {
    Opening = 'OPENING',
    Bet = 'BET',
    Win = 'WIN',
    Loss = 'LOSS',
    Refund = 'REFUND',
    Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
    Pending = 'PENDING',
    PendingReference = 'PENDING_REFERENCE',
    Processed = 'PROCESSED',
    Rejected = 'REJECTED',
    Failed = 'FAILED',
}

export enum FailureCode {
    InsufficientBalance = 'INSUFFICIENT_BALANCE',
    ReversalInsufficientBalance = 'REVERSAL_INSUFFICIENT_BALANCE',
    CurrencyMismatch = 'CURRENCY_MISMATCH',
    ReferenceNotFoundExpired = 'REFERENCE_NOT_FOUND_EXPIRED',
    InvalidReference = 'INVALID_REFERENCE',
    ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
    InternalKindNotAllowed = 'INTERNAL_KIND_NOT_ALLOWED',
}