// nano-di.ts
import "reflect-metadata";

// ===== 전역 오토 레지스트리 =====
const REG = Symbol.for("nanodi:registry");
function registry(): Set<Function> {
  const g = globalThis as any;
  if (!g[REG]) g[REG] = new Set<Function>();
  return g[REG];
}

// ===== 타입 =====
export type AbstractCtor<T = any> = abstract new (...args: any[]) => T;
export type Ctor<T = any> = new (...args: any[]) => T;
export type ClassLike<T = any> = Ctor<T> | AbstractCtor<T>;
export type Token<T = any> = string | symbol | ClassLike<T>;

// optional/lazy 주입을 위한 주입 아이템
type InjectItem =
  | Token
  | null
  | { token: Token; optional?: boolean; lazy?: boolean };

type DepSpec = { token: Token; optional?: boolean; lazy?: boolean };

type Provider<T = any> =
  | { provide: Token<T>; useClass: Ctor<T> }
  | { provide: Token<T>; useFactory: (...deps: any[]) => T; deps: Token[] }
  | { provide: Token<T>; useValue: T };

type AutoOptions = {
  provide?: Token | Token[]; // 생략 시: [Class, Symbol.for('di:I' + ClassName)]
  inject?: InjectItem[]; // 파라미터 순서대로; null은 타입 자동, 객체는 optional/lazy 지원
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
    registry().add(target as any); // 자동 등록
  };
}

// ===== 유틸 =====
const ROLE_SUFFIX =
  /(Adapter|Controller|Manager|Renderer|Handler|Service|Repository|Config|Initializer|Logger|Bus)$/i;

const DEBUG = true;
const log = (...a: any[]) => {
  if (DEBUG) console.log("[NanoDI]", ...a);
};
const tn = (x: Token) => (typeof x === "function" ? x.name : String(x));

const pascal = (s: string) =>
  s
    .replace(/^[a-z]/, (m) => m.toUpperCase())
    .replace(/[_-]([a-z])/g, (_, c) => c.toUpperCase());

/** 파라미터 이름 → 자동 토큰(역할 접미사면 I* 인터페이스 토큰) */
function autoTokenFromParamName(name: string): symbol {
  const p = pascal(name);
  if (ROLE_SUFFIX.test(p)) return Symbol.for(`di:I${p}`); // tradingViewAdapter → ITradingViewAdapter
  return Symbol.for(`di:${name}`); // emitChange → di:emitChange
}

function tokenByName(name: string): symbol {
  return Symbol.for(`di:${name}`);
}

function roleInterfaceTokenFor(name: string) {
  const p = pascal(name);
  if (ROLE_SUFFIX.test(p)) return Symbol.for(`di:I${p}`);
  return null;
}

// di:foo → di:IFoo 또는 Foo(class) 로 자동 alias
function aliasTokenIfAvailable(token: Token): Token {
  if (typeof token === "symbol") {
    const desc = (token as any).description as string | undefined;
    if (desc && desc.startsWith("di:")) {
      const raw = desc.slice(3); // 'serviceY'
      const P = pascal(raw); // 'ServiceY'
      const iTok = Symbol.for(`di:I${P}`); // Symbol(di:IServiceY)
      if (providers.has(iTok)) return iTok;
      for (const k of providers.keys()) {
        if (typeof k === "function" && (k as Function).name === P) return k;
      }
    }
  }
  return token;
}

// ===== 파라미터 이름 파싱(주석/개행 안전) =====
function parseCtorParamNames(klass: Function): string[] {
  const src = Function.prototype.toString.call(klass);
  const cleaned = src
    .replace(/\r\n?/g, "\n")
    .replace(/\/\/.*$/gm, "") // 라인 주석
    .replace(/\/\*[\s\S]*?\*\//g, "") // 블록 주석
    .replace(/\n/g, " ");
  const m = cleaned.match(/constructor\s*\(([^)]*)\)/);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.replace(/=.*/, "").trim())
    .map((p) => p.replace(/^\s*([A-Za-z_$][\w$]*)\s*(?::.*)?$/, "$1"));
}

// ===== 컨테이너 =====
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
  const iface = Symbol.for(`di:I${klass.name}`); // 기본 인터페이스 토큰도 함께 노출
  return [klass as unknown as Token, iface];
}

function depSpecs(klass: Function): DepSpec[] {
  const inj: InjectItem[] | undefined = Reflect.getMetadata(META_INJECT, klass);
  const rts: any[] = Reflect.getMetadata("design:paramtypes", klass) ?? [];
  const names = parseCtorParamNames(klass);
  const len = Math.max(inj?.length ?? 0, rts.length, names.length);

  const specs: DepSpec[] = new Array(len);
  for (let i = 0; i < len; i++) {
    const injItem = inj?.[i];
    if (injItem && typeof injItem === "object" && "token" in injItem) {
      specs[i] = {
        token: injItem.token,
        optional: !!injItem.optional,
        lazy: !!injItem.lazy,
      };
      continue;
    }
    if (injItem === null) {
      const rt = rts[i];
      if (rt && rt !== Object && rt !== Function) {
        specs[i] = { token: rt };
        continue;
      }
      specs[i] = { token: autoTokenFromParamName(names[i]) };
      continue;
    }
    if (injItem) {
      specs[i] = { token: injItem as Token };
      continue;
    }
    // 자동 추론
    const rt = rts[i];
    if (rt && rt !== Object && rt !== Function) {
      specs[i] = { token: rt };
      continue;
    }
    if (!names[i])
      throw new Error(
        `Cannot infer ${klass.name}() param #${i}. Add @Auto({inject:[...]}) or keep param names.`
      );
    specs[i] = { token: autoTokenFromParamName(names[i]) };
  }
  return specs;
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
  valueByName(name: string, v: any) {
    const primary = tokenByName(name); // di:name
    this.value(primary, v);
    const alias = roleInterfaceTokenFor(name); // di:IName (역할 접미사면)
    if (alias) this.value(alias, v);
  }
  bindValuesByName(map: Record<string, any>) {
    for (const k of Object.keys(map)) this.valueByName(k, (map as any)[k]);
  }
  factory<T>(token: Token<T>, deps: Token[], f: (...args: any[]) => T) {
    providers.set(token, { provide: token, useFactory: f, deps });
    log("📝 factory", tn(token));
  }
  factoryByNames(name: string, depNames: string[], f: (...args: any[]) => any) {
    this.factory(tokenByName(name), depNames.map(tokenByName), f);
  }

  resolve<T>(token: Token<T>): T {
    // alias 적용
    let tok: Token<T> = aliasTokenIfAvailable(token) as Token<T>;
    if (instances.has(tok)) return instances.get(tok);

    if (!providers.has(tok)) {
      if (tok !== token && providers.has(token)) tok = token;
    }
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
        const specs = depSpecs(prov.useClass);
        const args = specs.map((s) => {
          const aliased = aliasTokenIfAvailable(s.token);
          if (s.lazy) return () => this.resolve(aliased);
          if (!providers.has(aliased)) {
            if (s.optional) return undefined;
            ensureProvider(aliased);
          }
          return this.resolve(aliased);
        });
        log(
          "🏗️ new",
          tn(tok),
          "deps",
          specs.map((s) => tn(aliasTokenIfAvailable(s.token)))
        );
        inst = new prov.useClass(...args);
      }
      instances.set(tok, inst);
      return inst as T;
    } finally {
      resolving.delete(tok);
      stack.pop();
    }
  }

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
