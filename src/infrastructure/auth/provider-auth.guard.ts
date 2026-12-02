import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';

export interface ProviderIdentity {
  providerId: string;
  authenticated: boolean;
}

/**
 * Ponto de extensao explicito (Port) para integracao futura com IdP (Keycloak/Zitadel).
 * Decisao documentada em ARCHITECTURE.md conforme Secao 2 do SPEC.md.
 */
export interface ProviderIdentityPort {
  resolve(headers: Record<string, string | string[] | undefined>): Promise<ProviderIdentity>;
}

export const PROVIDER_IDENTITY_PORT = Symbol('PROVIDER_IDENTITY_PORT');

@Injectable()
export class NoopProviderIdentityAdapter implements ProviderIdentityPort {
  async resolve(
    headers: Record<string, string | string[] | undefined>,
  ): Promise<ProviderIdentity> {
    const raw = headers['x-provider-id'];
    const providerId = Array.isArray(raw) ? (raw[0] ?? 'anonymous') : (raw ?? 'anonymous');
    return { providerId, authenticated: false };
  }
}

/**
 * AuthGuard no-op explicito (Secao 2 do SPEC.md).
 * Em producao, basta substituir o adapter de ProviderIdentityPort por verificacao JWT/OIDC.
 */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    return true;
  }
}
