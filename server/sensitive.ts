// 프로젝트 안에 있어도 화면에 내주지 않는 파일(비밀번호·열쇠·git 내부). 파일 미리보기와 변경 읽기가 함께 쓴다.
import { basename, sep } from "node:path";

const SAFE_ENV_NAMES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);

/** 프로젝트 안이라도 미리보기로 내주면 안 되는 민감 파일인가. */
export function isSensitive(realPath: string): boolean {
  const parts = realPath.split(sep);
  if (parts.includes(".git") || parts.includes(".ssh") || parts.includes(".gnupg")) return true;
  const name = basename(realPath).toLowerCase();
  if ((name === ".env" || name.startsWith(".env.")) && !SAFE_ENV_NAMES.has(name)) return true;
  if (name === ".npmrc" || name === ".netrc" || name === ".pypirc" || name === "credentials.json") return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(name)) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore)$/.test(name)) return true;
  if (/^secrets?\.(json|ya?ml|toml|env)$/.test(name)) return true;
  return false;
}
