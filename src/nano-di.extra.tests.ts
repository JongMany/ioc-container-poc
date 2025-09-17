import "reflect-metadata";
import { Auto, NanoContainer } from "./nano-di-advanced";

// ===== 공통 =====
function section(t: string) {
  console.log("\n" + "=".repeat(10), t, "=".repeat(10));
}

/* ========== (A) 일반 + 다단계 그래프 ========== */

@Auto()
class EventBus {
  emit(e: string) {
    console.log("[bus]", e);
  }
}
@Auto()
class Updater {
  constructor(private emitChange: () => void) {}
  update() {
    this.emitChange();
  }
}
@Auto()
class ServiceC {
  name() {
    return "C";
  }
}
@Auto()
class ServiceB {
  constructor(private c: ServiceC) {}
  name() {
    return "B+" + this.c.name();
  }
}
@Auto()
class ServiceA {
  constructor(
    private serviceB: ServiceB, // 클래스 타입 자동
    private tradingViewAdapter: any, // 이름 → ITradingViewAdapter
    private updater: Updater, // 클래스 타입 자동
    private eventBus: EventBus // 클래스 타입 자동
  ) {}
  run() {
    this.updater.update();
    this.eventBus.emit("A.run");
    return `A->${this.serviceB.name()}`;
  }
}

/* ========== (B) 3-노드 순환참조(Ring) ========== */
// TDZ 회피: 타입은 any, 이름 기반 주입
@Auto()
class RingA {
  constructor(private ringB: any) {}
  id() {
    return "A";
  }
  partner() {
    return this.ringB.id();
  }
}
@Auto()
class RingB {
  constructor(private ringC: any) {}
  id() {
    return "B";
  }
  partner() {
    return this.ringC.id();
  }
}
@Auto()
class RingC {
  constructor(private ringA: any) {}
  id() {
    return "C";
  }
  partner() {
    return this.ringA.id();
  }
}

/* ========== (C) 추상 ↔ 다중 구현 + 런타임 선택(factory) ========== */
abstract class PaymentService {
  abstract pay(amount: number): string;
}

@Auto()
class StripePaymentService extends PaymentService {
  pay(n: number) {
    return `stripe:${n}`;
  }
}
@Auto()
class DummyPaymentService extends PaymentService {
  pay(n: number) {
    return `dummy:${n}`;
  }
}

// Consumer는 추상으로 받음 → factory가 어떤 구현을 리턴하든 OK
@Auto()
class Checkout {
  constructor(private paymentService: PaymentService) {}
  charge(n: number) {
    return this.paymentService.pay(n);
  }
}

/* ========== (D) Optional & Lazy ========== */
@Auto()
class Logger {
  log(s: string) {
    console.log("[log]", s);
  }
}

// optional: Logger가 없어도 동작
@Auto({ inject: [{ token: Symbol.for("di:ILogger"), optional: true }] })
class Telemetry {
  constructor(private logger?: Logger) {}
  send(s: string) {
    this.logger?.log(`telemetry:${s}`);
  }
}

/** lazy: Heavy는 무거워서 실제 접근 시에만 생성하고 싶다 */
@Auto()
class Heavy {
  constructor() {
    console.log("Heavy constructed");
  }
  work() {
    return "heavy-work";
  }
}

// Lazy는 "함수"를 주입받아 필요할 때 resolve
@Auto({ inject: [{ token: Heavy, lazy: true }] })
class Analytics {
  constructor(private getHeavy: () => Heavy) {}
  run() {
    const h = this.getHeavy();
    return h.work();
  }
}

/* ========== 실행 ========== */
(async function run() {
  const c = new NanoContainer();
  c.addDiscovered();

  section("Bind runtime values");
  c.bindValuesByName({
    emitChange: () => console.log("🔥 emitChange"),
    tradingViewAdapter: { mock: true },
    // 런타임 스위치: 'useStripe' true면 Stripe, 아니면 Dummy
    "env:useStripe": true,
  });

  // (C) PaymentService를 런타임 조건으로 선택하는 factory
  c.factory(
    PaymentService,
    [Symbol.for("di:env:useStripe")],
    (useStripe: boolean) =>
      useStripe ? new StripePaymentService() : new DummyPaymentService()
  );

  // (A) 일반 + 다단계
  section("(A) General + Multi-level");
  const a = c.resolve(ServiceA);
  console.log(a.run()); // 🔥 emitChange + [bus] A.run + "A->B+C"

  // (B) 3-노드 순환
  section("(B) 3-node circular");
  const ra = c.resolve(RingA);
  const rb = c.resolve(RingB);
  const rc = c.resolve(RingC);
  console.log("A->", ra.partner(), " B->", rb.partner(), " C->", rc.partner());

  // (C) 추상 ↔ 다중 구현 선택
  section("(C) Abstract multi-impl via factory");
  const checkout = c.resolve(Checkout);
  console.log("charge(42)=", checkout.charge(42)); // stripe:42 (env에 따라 dummy:42)

  // (D) Optional & Lazy
  section("(D1) Optional (with logger present)");
  const tel1 = c.resolve(Telemetry); // Logger가 자동 등록되어 있으므로 로그 출력
  tel1.send("hello");

  section("(D2) Optional (without logger)");
  // Logger를 제거해 optional 동작 확인 (테스트 편의상 새 컨테이너)
  const c2 = new NanoContainer();
  c2.addDiscovered();
  c2.bindValuesByName({ emitChange: () => {}, tradingViewAdapter: {} });
  // Logger 미등록 상태
  const tel2 = c2.resolve(Telemetry); // 에러 없음
  tel2.send("silent"); // 로그 출력 없음

  section("(D3) Lazy");
  const analytics = c.resolve(Analytics);
  console.log("Before run"); // Heavy 아직 생성 안됨
  console.log("analytics.run() ->", analytics.run()); // 이때 Heavy constructed

  // (E) 실패 케이스: 존재하지 않는 토큰
  section("(E) Missing dependency should fail fast");
  @Auto()
  class NeedMissing {
    constructor(private unknownService: any) {}
  }
  try {
    c.resolve(NeedMissing);
  } catch (e: any) {
    console.log("Expected error:", e.message.split("\n")[0]);
  }

  console.log("\n✅ Done.");
})();
