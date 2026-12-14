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
};
