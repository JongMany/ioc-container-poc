// nano-di.ts
import "reflect-metadata";

// ---------- 전역 오토 레지스트리 ----------
const REG = Symbol.for("nanodi:registry");
function registry(): Set<Function> {
  const g = globalThis as any;
  if (!g[REG]) g[REG] = new Set<Function>();
  return g[REG];
}

// ---------- 타입 ----------
export type AbstractCtor<T = any> = abstract new (...args: any[]) => T;
export type Ctor<T = any> = new (...args: any[]) => T;
export type ClassLike<T = any> = Ctor<T> | AbstractCtor<T>;
export type Token<T = any> = string | symbol | ClassLike<T>;

// Provider는 실제 new 가능한 구체 클래스만
type Provider<T = any> =
  | { provide: Token<T>; useClass: Ctor<T> }
  | { provide: Token<T>; useFactory: (...deps: any[]) => T; deps: Token[] }
  | { provide: Token<T>; useValue: T };

type AutoOptions = {
  provide?: Token | Token[]; // 생략 시: [Class, Symbol.for('di:I' + ClassName)]
  inject?: (Token | null)[]; // 생략 시: 타입(reflect) + 파라미터명 기반 자동 추론
};

const META_PROVIDES = "nano:provides";
const META_INJECT = "nano:inject";

export function Auto(opts: AutoOptions = {}): ClassDecorator {
  return (target) => {
    if (opts.provide) {
      Reflect.defineMetadata(
        META_PROVIDES,
        Array.isArray(opts.provide) ? opts.provide : [opts.provide],
        target
      );
    }
    if (opts.inject) {
      Reflect.defineMetadata(META_INJECT, opts.inject.slice(), target);
    }
    // 자동 등록: 모듈 로드시 전역 레지스트리에 push
    registry().add(target as any);
  };
}

// ---------- 유틸 (토큰/이름 변환) ----------
const ROLE_SUFFIX =
  /(Adapter|Controller|Manager|Renderer|Handler|Service|Repository|Config|Initializer|Logger|Bus)$/i;

const pascal = (s: string) =>
  s
    .replace(/^[a-z]/, (m) => m.toUpperCase())
    .replace(/[_-]([a-z])/g, (_, c) => c.toUpperCase());

function roleInterfaceTokenFor(name: string) {
  const p = pascal(name);
  if (ROLE_SUFFIX.test(p)) return Symbol.for(`di:I${p}`); // ex) tradingViewAdapter -> ITradingViewAdapter
  return null;
}
const DEBUG = true;
const log = (...a: any[]) => {
  if (DEBUG) console.log("[NanoDI]", ...a);
};
const tn = (x: Token) => (typeof x === "function" ? x.name : String(x));

/** 파라미터 이름 → 자동 토큰 (역할 접미사면 I* 인터페이스 토큰, 그 외는 di:* 일반 토큰) */
function autoTokenFromParamName(name: string): symbol {
  const p = pascal(name);
  if (ROLE_SUFFIX.test(p)) return Symbol.for(`di:I${p}`); // e.g. tradingViewAdapter → ITradingViewAdapter
  return Symbol.for(`di:${name}`); // e.g. emitChange → di:emitChange
}

function tokenByName(name: string): symbol {
  if (/^I[A-Z]/.test(name)) return Symbol.for(`di:${name}`); // 인터페이스 풍 이름
  return Symbol.for(`di:${name}`);
}

// nano-di.ts (교체)
function parseCtorParamNames(klass: Function): string[] {
  // 1) 원본 문자열 가져오기
  const src = Function.prototype.toString.call(klass);

  // 2) 라인 주석/블록 주석 제거 후 개행을 공백으로
  const cleaned = src
    .replace(/\r\n?/g, "\n")
    .replace(/\/\/.*$/gm, "") // ← 라인 주석 제거
    .replace(/\/\*[\s\S]*?\*\//g, "") // ← 블록 주석 제거
    .replace(/\n/g, " ");

  // 3) constructor 괄호 안만 추출
  const m = cleaned.match(/constructor\s*\(([^)]*)\)/);
  if (!m) return [];

  // 4) 파라미터 토큰화
  return (
    m[1]
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => p.replace(/=.*/, "").trim()) // 기본값 제거
      // "name: Type" → "name"  |  "name" 그대로
      .map((p) => p.replace(/^\s*([A-Za-z_$][\w$]*)\s*(?::.*)?$/, "$1"))
  );
}

// ---------- 컨테이너 ----------
const providers = new Map<Token, Provider>();
const instances = new Map<Token, any>();
const proxies = new Map<Token, any>();
const resolving = new Set<Token>();
const stack: Token[] = [];

function ensureProvider(token: Token) {
  if (!providers.has(token)) {
    const path = [...stack.map(tn), tn(token)].join(" → ");
    throw new Error(`Provider not found: ${tn(token)}\n  at: ${path}`);
  }
}

function providesOf(klass: Function): Token[] {
  const p: Token[] | undefined = Reflect.getMetadata(META_PROVIDES, klass);
  if (p?.length) return p;
  // provide 생략: 클래스 자체 + I{ClassName}
  const iface = Symbol.for(`di:I${klass.name}`);
  return [klass as unknown as Token, iface];
}

function aliasTokenIfAvailable(token: Token): Token {
  if (typeof token === "symbol") {
    const desc = (token as any).description as string | undefined;
    if (desc && desc.startsWith("di:")) {
      const raw = desc.slice(3); // 'serviceY'
      const P = pascal(raw); // 'ServiceY'
      const iTok = Symbol.for(`di:I${P}`); // Symbol(di:IServiceY)
      if (providers.has(iTok)) return iTok;
      for (const k of providers.keys()) {
        // 클래스 토큰도 확인
        if (typeof k === "function" && (k as Function).name === P) return k;
      }
    }
  }
  return token;
}

function ctorTokens(klass: Function): Token[] {
  const inj: (Token | null)[] | undefined = Reflect.getMetadata(
    META_INJECT,
    klass
  );
  const rts: any[] = Reflect.getMetadata("design:paramtypes", klass) ?? [];
  const names = parseCtorParamNames(klass);
  const len = Math.max(inj?.length ?? 0, rts.length, names.length);

  const out: Token[] = new Array(len);
  for (let i = 0; i < len; i++) {
    // 1) 명시 주입 우선
    if (inj && inj[i] !== undefined) {
      if (inj[i] === null) {
        const rt = rts[i];
        if (rt && rt !== Object && rt !== Function) {
          out[i] = rt;
          continue;
        }
        // null인데 타입 불명 → 이름으로 토큰 생성
        out[i] = autoTokenFromParamName(names[i]);
        continue;
      }
      out[i] = inj[i] as Token;
      continue;
    }
    // 2) 타입 자동
    const rt = rts[i];
    if (rt && rt !== Object && rt !== Function) {
      out[i] = rt;
      continue;
    }
    // 3) 이름 자동
    if (!names[i])
      throw new Error(
        `Cannot infer ${klass.name}() param #${i}. Add @Auto({inject:[...]}) or keep param names.`
      );
    out[i] = autoTokenFromParamName(names[i]);
  }
  return out;
}

function proxyOf(token: Token) {
  if (proxies.has(token)) return proxies.get(token);
  const prx = new Proxy(
    {},
    {
      get: (_t, key) => {
        const real = instances.get(token);
        if (!real)
          throw new Error(
            `Access before ready (circular): ${tn(token)}.${String(key)}`
          );
        return (real as any)[key];
      },
    }
  );
  proxies.set(token, prx);
  return prx;
}

export class NanoContainer {
  /** 폴더 전체 eager import 이후, 발견된 클래스들을 한 번에 등록 */
  addDiscovered() {
    for (const k of registry()) this.add(k as any);
  }
  add<C extends new (...args: any[]) => any>(klass: C) {
    for (const tok of providesOf(klass)) {
      providers.set(tok, { provide: tok, useClass: klass });
      log("📝 class", `${tn(tok)} → ${klass.name}`);
    }
  }
  value<T>(token: Token<T>, v: T) {
    providers.set(token, { provide: token, useValue: v });
    log("📝 value", tn(token));
  }
  /** 이름으로 값 바인딩 (자동 토큰 규칙 사용) */
  valueByName(name: string, v: any) {
    const primary = tokenByName(name); // di:tradingViewAdapter
    this.value(primary, v);

    // 역할 접미사면 인터페이스 토큰도 같이 바인딩
    const alias = roleInterfaceTokenFor(name); // di:ITradingViewAdapter
    if (alias) this.value(alias, v);
  }

  /** 여러 값 한 번에 */
  bindValuesByName(map: Record<string, any>) {
    for (const k of Object.keys(map)) this.valueByName(k, (map as any)[k]);
  }
  factory<T>(token: Token<T>, deps: Token[], f: (...args: any[]) => T) {
    providers.set(token, { provide: token, useFactory: f, deps });
    log("📝 factory", tn(token));
  }
  /** 이름으로 팩토리 등록 */
  factoryByNames(name: string, depNames: string[], f: (...args: any[]) => any) {
    this.factory(tokenByName(name), depNames.map(tokenByName), f);
  }

  resolve<T>(token: Token<T>): T {
    // 🔁 alias 적용
    let tok: Token<T> = aliasTokenIfAvailable(token) as Token<T>;

    if (instances.has(tok)) return instances.get(tok);

    // ensureProvider 전에 alias 토큰 기준으로 확인
    if (!providers.has(tok)) {
      // 마지막 시도로 원본 토큰도 확인 (로그용 경로에 도움)
      if (tok !== token && providers.has(token)) tok = token;
    }

    // 기존: ensureProvider(token) → 변경: ensureProvider(tok)
    ensureProvider(tok);

    const prov = providers.get(tok)!;

    if (resolving.has(tok)) {
      log("♻️ circular → proxy for", tn(tok));
      return proxyOf(tok) as T;
    }

    stack.push(tok);
    resolving.add(tok);
    try {
      let inst: any;
      if ("useValue" in prov) {
        inst = prov.useValue;
        log("✅ value", tn(tok));
      } else if ("useFactory" in prov) {
        const args = (prov.deps ?? []).map((d) => this.resolve(d));
        log("🔧 factory", tn(tok), "deps", (prov.deps ?? []).map(tn));
        inst = prov.useFactory(...args);
      } else {
        const deps = ctorTokens(prov.useClass);
        const args = deps.map((d) => this.resolve(d));
        log("🏗️ new", tn(tok), "deps", deps.map(tn));
        inst = new prov.useClass(...args);
      }
      instances.set(tok, inst);
      return inst as T;
    } finally {
      resolving.delete(tok);
      stack.pop();
    }
  }
  /** 이름으로 resolve (TOKENS 불필요) */
  resolveByName<T = any>(name: string): T {
    return this.resolve<T>(tokenByName(name));
  }

  dispose() {
    providers.clear();
    instances.clear();
    proxies.clear();
    resolving.clear();
    stack.length = 0;
  }
}
