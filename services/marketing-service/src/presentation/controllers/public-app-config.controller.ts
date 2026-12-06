import { Request, Response, NextFunction } from "express";
import { AppError, ApiResponse, parseAppExperienceKey, parseClientPlatform } from "@city-market/shared";
import { PublicAppConfigService } from "../../application/services/public-app-config.service";

/** Longest accepted ?version= value (the shared parser accepts at most 64 characters too). */
export const MAX_VERSION_PARAM_LENGTH = 64;
// Printable ASCII only: no control characters, no whitespace inside
const VERSION_CHARS = /^[\x21-\x7e]+$/;

const matchesEtag = (header: string | undefined, etag: string): boolean => {
  if (!header) return false;
  if (header.trim() === "*") return true;
  // Weak comparison (RFC 9110 §13.1.2): W/ prefixes are ignored
  const strip = (t: string) => t.trim().replace(/^W\//, "");
  return header.split(",").some((t) => strip(t) === etag);
};

// GET /public/app-config/:appKey?platform=android|ios|web&version=x.y.z
//
// - appKey must be one of the five gated keys, exactly (case-sensitive): otherwise 404.
// - platform is optional; when given it must be android, ios or web (any case): otherwise 400.
// - version is optional; when given it must be a single printable value of at most 64
//   characters: otherwise 400. A value that is well-formed but not a valid version ("1.0 beta")
//   is accepted and treated as unknown: force update is then not applied (fail open), and
//   every other mode is still served. Version gating applies only to android and ios.
// - Any other query parameter is ignored.
export class PublicAppConfigController {
  constructor(private readonly service: PublicAppConfigService) {}

  get = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const appKey = parseAppExperienceKey(req.params.appKey);
      if (!appKey) throw new AppError(404, "unknown_app_key");

      const { platform: rawPlatform, version: rawVersion } = req.query;
      let platform: string | null = null;
      if (rawPlatform !== undefined) {
        if (typeof rawPlatform !== "string" || !parseClientPlatform(rawPlatform)) throw new AppError(400, "invalid_platform");
        platform = parseClientPlatform(rawPlatform);
      }
      let version: string | null = null;
      if (rawVersion !== undefined) {
        if (typeof rawVersion !== "string" || rawVersion.length > MAX_VERSION_PARAM_LENGTH || !VERSION_CHARS.test(rawVersion)) {
          throw new AppError(400, "invalid_version");
        }
        version = rawVersion;
      }

      const { body, etag, maxAgeSeconds } = await this.service.get(appKey, { platform, version });

      res.set("Cache-Control", `public, max-age=${maxAgeSeconds}`);
      res.set("ETag", etag);
      if (matchesEtag(req.get("If-None-Match"), etag)) {
        res.status(304).end();
        return;
      }
      res.status(200).json(ApiResponse.success(body));
    } catch (err) {
      next(err);
    }
  };
}
