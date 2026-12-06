import { Logger } from "./logger.js";
import { config as dotenvConfig } from "dotenv";
import { duplicateSecretNames, secretProblem } from "./secret-validation.js";

export interface ConfigSchema {
  [key: string]: {
    env: string;
    default?: any;
    required?: boolean;
    sensitive?: boolean;
    /**
     * A signing key or client secret: always required, never defaulted, and rejected when it
     * is empty, whitespace, a placeholder, a known public value or too weak. All `secret`
     * values of one schema must also differ from each other.
     */
    secret?: boolean;
  };
}

export interface ConfigResolution<T> {
  config: T;
  /** Required variables that are unset or empty */
  missing: string[];
  /** "NAME (problem)" entries for unacceptable secrets; never contains a value */
  invalid: string[];
}

export class ConfigLoader {
  /** Pure: reads `env`, never exits, never logs. */
  static resolve<T>(schema: ConfigSchema, env: NodeJS.ProcessEnv = process.env): ConfigResolution<T> {
    const config: any = {};
    const missing: string[] = [];
    const invalid: string[] = [];
    const secrets: [string, string | undefined][] = [];

    for (const [key, details] of Object.entries(schema)) {
      if (details.secret && details.default !== undefined) {
        // A programming error, not an environment one: a secret must never have a default
        throw new Error(`Config schema: secret ${details.env} must not declare a default`);
      }
      const value = env[details.env];

      if (details.secret) {
        secrets.push([details.env, value]);
        const problem = secretProblem(value);
        if (problem === "missing") missing.push(details.env);
        else if (problem) invalid.push(`${details.env} (${problem})`);
        else config[key] = value;
        continue;
      }

      if (!value || value === "") {
        if (details.required) {
          missing.push(details.env);
        } else {
          config[key] = details.default;
        }
      } else {
        // Simple type conversion
        if (typeof details.default === "number") {
          config[key] = Number(value);
        } else if (typeof details.default === "boolean") {
          config[key] = value === "true";
        } else {
          config[key] = value;
        }
      }
    }

    for (const names of duplicateSecretNames(secrets)) invalid.push(`${names.join(" == ")} (shared_value)`);

    return { config: config as T, missing, invalid };
  }

  static load<T>(schema: ConfigSchema): T {
    // 1. Load the .env file quietly (never overrides variables already set)
    dotenvConfig({ quiet: true } as any);

    const { config, missing, invalid } = ConfigLoader.resolve<any>(schema);

    // Production Safety: Check for default secrets in production
    if (process.env.NODE_ENV === "production") {
      for (const [key, details] of Object.entries(schema)) {
        if (details.sensitive && details.default && config[key] === details.default) {
          Logger.error(`CRITICAL: Sensitive variable ${details.env} is using a default value in production!`);
          process.exit(1);
        }
      }
    }

    if (missing.length > 0) {
      Logger.error(`CRITICAL: Missing required environment variables: ${missing.join(", ")}`);
      process.exit(1);
    }

    if (invalid.length > 0) {
      Logger.error(`CRITICAL: Unacceptable secret environment variables: ${invalid.join(", ")}`);
      process.exit(1);
    }

    return config as T;
  }
}
