'use strict';
// Source trees used by the engine tests: one tiny repo per supported language.
module.exports = {
  tsApi: {
    language: 'ts',
    domains: ['checkout'],
    files: {
      'package.json': JSON.stringify({ name: '@acme/api' }),
      'src/util.ts': `export function formatName(n: string): string {
  return n.trim();
}
`,
      'src/service.ts': `import { formatName } from './util';

export class Greeter {
  private suffix = '!';

  greet(name: string): string {
    return this.decorate(formatName(name));
  }

  private decorate(s: string): string {
    return s + this.suffix;
  }
}

export function run(): string {
  const g = new Greeter();
  return g.greet('x');
}
`,
      'src/controller.ts': `import { Controller, Get } from '@nestjs/common';
import { run } from './service';

@Controller('orders')
export class OrdersController {
  @Get('list')
  list(): string {
    return run();
  }
}
`,
    },
  },
  tsClient: {
    language: 'ts',
    tags: ['role:app'],
    files: {
      'package.json': JSON.stringify({ name: 'client-app' }),
      'src/main.ts': `import { run } from '@acme/api';

export function main(): string {
  return run();
}
`,
    },
  },
  javaSvc: {
    language: 'java',
    domains: ['external'],
    files: {
      'src/main/java/demo/OrderController.java': `package demo;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {
  private final OrderService service = new OrderService();

  @GetMapping("/orders")
  public String list() {
    return service.load();
  }
}
`,
      'src/main/java/demo/OrderService.java': `package demo;

public class OrderService {
  public String load() {
    return format("orders");
  }

  private String format(String s) {
    return s.toUpperCase();
  }
}
`,
    },
  },
  kotlinApp: {
    language: 'kotlin',
    files: {
      'app/src/main/kotlin/demo/Repo.kt': `package demo

class Repo {
    fun fetch(): String = normalise("x")

    private fun normalise(s: String): String = s.trim()
}

class Screen(private val repo: Repo) {
    fun show(): String = repo.fetch()
}
`,
    },
  },
  swiftApp: {
    language: 'swift',
    files: {
      'Sources/Repo.swift': `class Repo {
    func fetch() -> String {
        return normalise("x")
    }

    private func normalise(_ s: String) -> String {
        return s
    }
}

class Screen {
    let repo: Repo
    init(repo: Repo) { self.repo = repo }

    func show() -> String {
        return repo.fetch()
    }
}
`,
    },
  },
  rubyApi: {
    language: 'ruby',
    files: {
      'config/routes.rb': `Rails.application.routes.draw do
  namespace :api do
    resources :orders, only: [:index, :show]
  end
end
`,
      'app/controllers/orders_controller.rb': `module Api
  class OrdersController < ApplicationController
    def index
      render json: load_orders
    end

    def show
      Order.find(params[:id])
    end

    private

    def load_orders
      OrderService.fetch_all
    end
  end
end
`,
      'app/services/order_service.rb': `class OrderService
  def self.fetch_all
    new.run
  end

  def run
    normalise(1)
  end

  def normalise(x)
    x
  end
end
`,
      'app/workers/mail_worker.rb': `class MailWorker
  include Sidekiq::Worker

  def perform(id)
    OrderService.fetch_all
  end
end
`,
      'app.rb': `get '/ping' do
  OrderService.fetch_all
end
`,
    },
  },
  objcLib: {
    language: 'objc',
    files: {
      'Repo.m': `@implementation Repo
- (NSString *)fetch {
  return [self normalise:@"x"];
}
- (NSString *)normalise:(NSString *)s {
  return s;
}
@end

@implementation Screen
- (void)show {
  Repo *r = [[Repo alloc] init];
  [r fetch];
}
@end

static int helper(int a) { return a + 1; }
int main(int argc, char *argv[]) { return helper(argc); }
`,
    },
  },
  goTool: {
    language: 'go',
    files: {
      'go.mod': 'module example.com/tool\n\ngo 1.21\n',
      'main.go': `package main

import "fmt"

func helper(s string) string {
	return s + "!"
}

func main() {
	fmt.Println(helper("x"))
}
`,
    },
  },
  pyJobs: {
    language: 'python',
    files: {
      'requirements.txt': 'requests==2.32.0\n',
      'jobs/__init__.py': 'from .store import open_store\n',
      'jobs/store.py': `from typing import overload

class Base:
    def __init__(self, path):
        self.path = path

    def save(self, row):
        return self.check(row)

    def check(self, row):
        return row

class Store(Base):
    def check(self, row):
        return super().check(row)

    @property
    def size(self):
        return 0

@overload
def open_store(path: str) -> Store: ...
def open_store(path=None):
    return Store(path)
`,
      'jobs/run.py': `import json
import jobs
from jobs import open_store
from jobs.store import Store
from . import store as st

class Worker:
    def __init__(self, store: Store):
        self.store = store
        self.own = st.Store("own")

    def step(self, cache, rows):
        self.store.save(rows)
        self.own.save(rows)
        cache.get("save")
        rows.append(json.dumps(rows))
        for row in rows:
            row.launch()

    async def loop(self):
        await self.step({}, [])

def main():
    jobs.open_store("a")
    with_default = Worker(open_store("b"))
    with_default.loop()

if __name__ == "__main__":
    main()
`,
    },
  },
};
