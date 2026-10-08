import { Strategy as JwtStrategy, ExtractJwt, StrategyOptions } from "passport-jwt";
import { AUTH_AUDIENCE, AUTH_ISSUER, authenticateAccessClaims, InvalidAuthTokenError, resolveAuthSecret } from "../sessions";
export type { AccessClaims as JwtPayload } from "../sessions";

const options: StrategyOptions = {
  jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
  secretOrKey: resolveAuthSecret(),
  issuer: AUTH_ISSUER,
  audience: AUTH_AUDIENCE,
  algorithms: ["HS256"],
};

export const jwtStrategy = new JwtStrategy(options, async (payload: unknown, done) => {
  try {
    const { user } = await authenticateAccessClaims(payload);

    return done(null, {
      id: user.id,
      email: user.email,
      role: user.role,
      orgId: user.orgId,
      tier: user.tier,
    });
  } catch (err) {
    if (err instanceof InvalidAuthTokenError) return done(null, false);
    return done(err, false);
  }
});
