import "reflect-metadata";
import { Auto, NanoContainer } from "./nano-di.v2";

// === 공통 ===
function section(title: string) {
  console.log("\n" + "=".repeat(10), title, "=".repeat(10));
}

/* ========== (1) 일반 DI ========== */

@Auto()
class EventBus {
  on(ev: string, cb: Function) {}
}

@Auto()
class Updater {
  constructor(private emitChange: () => void) {}
  update() {
    this.emitChange();
  }
}

@Auto()
class ServiceB {
  getName() {
    return "ServiceB";
  }
}

@Auto()
class ServiceA {
  constructor(
    private serviceB: ServiceB, // 클래스 타입 자동
    private tradingViewAdapter: any, // 이름→ ITradingViewAdapter 토큰
    private updater: Updater, // 클래스 타입 자동
    private eventBus: EventBus // 클래스 타입 자동
  ) {}
  doWork() {
    this.updater.update();
    return `A->${this.serviceB.getName()} | hasAdapter=${!!this
      .tradingViewAdapter}`;
  }
}

/* ========== (2) 순환참조 ========== */
/**
 * 중요: 여기서는 파라미터 타입을 'any'로 두어서
 * TS가 __metadata('design:paramtypes',[ServiceY]) 같은 런타임 참조를 만들지 않도록 합니다.
 * 그러면 우리 컨테이너가 파라미터 이름(serviceX/serviceY) → I{PascalCase} 토큰으로 자동 주입합니다.
 */

@Auto()
class ServiceX {
  constructor(private serviceY: any) {}
  getName() {
    return "X";
  }
  partner() {
    return this.serviceY.getName();
  }
}

@Auto()
class ServiceY {
  constructor(private serviceX: any) {}
  getName() {
    return "Y";
  }
  partner() {
    return this.serviceX.getName();
  }
}

/* ========== (3) 추상 ↔ 구체 매핑 ========== */

abstract class AbstractRepo {
  abstract find(): string;
}

@Auto({ provide: AbstractRepo })
class ConcreteRepo extends AbstractRepo {
  find() {
    return "concrete-data";
  }
}

@Auto()
class RepoConsumer {
  constructor(private repo: AbstractRepo) {}
  read() {
    return this.repo.find();
  }
}

/* ========== 실행 ========== */

(async function run() {
  const c = new NanoContainer();

  section("Auto-register discovered classes");
  c.addDiscovered(); // @Auto된 클래스들 일괄 등록

  section("Bind runtime values (by name)");
  c.bindValuesByName({
    emitChange: () => console.log("🔥 emitChange called"),
    tradingViewAdapter: { mock: true },
  });

  section("(1) General DI");
  const a = c.resolve(ServiceA);
  const a2 = c.resolveByName("ServiceA");
  console.log("a2:", a2);
  console.log("ServiceA.doWork():", a.doWork());

  section("(3) Abstract → Concrete");
  const consumer = c.resolve(RepoConsumer);
  console.log("RepoConsumer.read():", consumer.read());

  section("(2) Circular DI");
  const x = c.resolve(ServiceX);
  const y = c.resolve(ServiceY);
  console.log("X.partner():", x.partner());
  console.log("Y.partner():", y.partner());

  section("Resolve by name interface token (bonus)");
  const iUpdater = c.resolveByName<Updater>("IUpdater");
  iUpdater.update();

  console.log("\n✅ All tests done");
})();
