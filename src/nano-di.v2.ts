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

type Provider<T = any> =
  // useClass 는 "new 가능한" 구체 클래스만!
  | { provide: Token<T>; useClass: Ctor<T> }
  | { provide: Token<T>; useFactory: (...deps: any[]) => T; deps: Token[] }
  | { provide: Token<T>; useValue: T };
type AutoOptions = {
  provide?: Token | Token[]; // 생략 시: [Class, Symbol.for('di:I' + ClassName), Symbol.for('di:' + ClassName)]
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
    // 자동 등록
    registry().add(target as any);
  };
}

// ---------- 유틸 (토큰/이름 변환/파싱) ----------
const DEBUG = true;
const log = (...a: any[]) => {
  if (DEBUG) console.log("[NanoDI]", ...a);
};
const tn = (x: Token) => (typeof x === "function" ? x.name : String(x));

const pascal = (s: string) =>
  s
    .replace(/^[a-z]/, (m) => m.toUpperCase())
    .replace(/[_-]([a-z])/g, (_, c) => c.toUpperCase());

// 이름에서 가능한 모든 토큰 후보 생성: di:name, di:PascalName, di:I<PascalName>
function nameVariants(name: string): symbol[] {
  const base = name.trim();
  const p = pascal(base);
  const out = new Set<symbol>();
  out.add(Symbol.for(`di:${base}`)); // 원형
  out.add(Symbol.for(`di:${p}`)); // Pascal
  out.add(Symbol.for(`di:I${p}`)); // 인터페이스 풍
  return [...out];
}

// "IName" 처럼 I+대문자 시작이면 baseName을 Name으로도 시도
function baseName(name: string): string {
  return /^I[A-Z]/.test(name) ? name.slice(1) : name;
}

/** 문자열 이름 → 기본 토큰 (주 토큰만; alias가 나머지 매핑 처리) */
function tokenByName(name: string): symbol {
  return Symbol.for(`di:${name}`);
}

/** 파라미터 이름 → 기본 자동 토큰 (제너럴: I<PascalName> 우선) */
function autoTokenFromParamName(name: string): symbol {
  return Symbol.for(`di:I${pascal(name)}`);
}

// 파라미터 이름 파싱 (라인/블록 주석, 기본값 제거, 타입표기 제거)
function parseCtorParamNames(klass: Function): string[] {
  const cleaned = Function.prototype.toString
    .call(klass)
    .replace(/\r\n?/g, "\n")
    .replace(/\/\/.*$/gm, "") // 라인 주석 제거
    .replace(/\/\*[\s\S]*?\*\//g, "") // 블록 주석 제거
    .replace(/\n/g, " ");
  const m = cleaned.match(/constructor\s*\(([^)]*)\)/);
  if (!m) return [];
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

// ---------- 컨테이너 내부 상태 ----------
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

/** 클래스가 제공하는 토큰들: Class 자체 + di:I<Class> + di:<Class> */
function providesOf(klass: Function): Token[] {
  const p: Token[] | undefined = Reflect.getMetadata(META_PROVIDES, klass);
  if (p?.length) return p;
  const iFace = Symbol.for(`di:I${klass.name}`);
  const named = Symbol.for(`di:${klass.name}`);
  return [klass as unknown as Token, iFace, named];
}

/** 생성자 의존성 토큰 추출: @Auto.inject > design:paramtypes > 파라미터 이름 */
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
    if (!names[i]) {
      throw new Error(
        `Cannot infer ${klass.name}() param #${i}. Add @Auto({inject:[...]}) or keep param names.`
      );
    }
    out[i] = autoTokenFromParamName(names[i]);
  }
  return out;
}

/** 이름(sym) 토큰 → 등록된 인터페이스/클래스 토큰으로 alias */
function aliasTokenIfAvailable(token: Token): Token {
  if (typeof token === "symbol") {
    const desc = (token as any).description as string | undefined;
    if (desc?.startsWith("di:")) {
      // desc 예: 'di:foo', 'di:Foo', 'di:IFoo'
      const raw0 = desc.slice(3); // 'foo' | 'Foo' | 'IFoo'
      const candidates: string[] = [];
      const base = baseName(raw0);
      // 원문/베이스 모두 시도
      candidates.push(raw0, base);

      for (const c of candidates) {
        for (const v of nameVariants(c)) {
          if (providers.has(v)) return v; // 등록된 이름 심볼(여러 변형 중 하나)이면 그것으로
        }
        // 클래스 이름 매칭 (Pascal로)
        const P = pascal(c);
        for (const k of providers.keys()) {
          if (typeof k === "function" && (k as Function).name === P) return k;
        }
      }
    }
  }
  return token;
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

// ---------- 컨테이너 ----------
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

  /** 이름으로 값 바인딩: di:name, di:PascalName, di:I<PascalName> 전부 등록 */
  valueByName(name: string, v: any) {
    const names = new Set<string>([name, baseName(name)]);
    for (const n of names) {
      for (const tok of nameVariants(n)) {
        this.value(tok, v);
      }
    }
  }

  /** 여러 값 한 번에 */
  bindValuesByName(map: Record<string, any>) {
    for (const k of Object.keys(map)) this.valueByName(k, (map as any)[k]);
  }

  factory<T>(token: Token<T>, deps: Token[], f: (...args: any[]) => T) {
    providers.set(token, { provide: token, useFactory: f, deps });
    log("📝 factory", tn(token));
  }

  /** 이름으로 팩토리 등록: 모든 이름 변형 토큰으로 동일 팩토리 바인딩 */
  factoryByNames(name: string, depNames: string[], f: (...args: any[]) => any) {
    const depTokens = depNames.map((n) => tokenByName(n));
    const names = new Set<string>([name, baseName(name)]);
    for (const n of names) {
      for (const tok of nameVariants(n)) {
        this.factory(tok, depTokens, f);
      }
    }
  }

  resolve<T>(token: Token<T>): T {
    // ⬇️ 이름 심볼이면 등록된 인터페이스/클래스 토큰으로 alias
    token = aliasTokenIfAvailable(token) as Token<T>;

    if (instances.has(token)) return instances.get(token);
    ensureProvider(token);
    const prov = providers.get(token)!;

    if (resolving.has(token)) {
      log("♻️ circular → proxy for", tn(token));
      return proxyOf(token) as T;
    }

    stack.push(token);
    resolving.add(token);
    try {
      let inst: any;
      if ("useValue" in prov) {
        inst = prov.useValue;
        log("✅ value", tn(token));
      } else if ("useFactory" in prov) {
        const args = (prov.deps ?? []).map((d) => this.resolve(d));
        log("🔧 factory", tn(token), "deps", (prov.deps ?? []).map(tn));
        inst = prov.useFactory(...args);
      } else {
        const deps = ctorTokens(prov.useClass);
        const args = deps.map((d) => this.resolve(d));
        log("🏗️ new", tn(token), "deps", deps.map(tn));
        inst = new prov.useClass(...args);
      }
      instances.set(token, inst);
      return inst as T;
    } finally {
      resolving.delete(token);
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
