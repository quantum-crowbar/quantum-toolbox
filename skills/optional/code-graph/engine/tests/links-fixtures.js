'use strict';
// Services that talk to each other in the ways real code does it. The expected links are listed in service-links.test.js.
const pkg = (name, deps = {}) => JSON.stringify({ name, dependencies: Object.fromEntries(Object.entries(deps).map(([k, v]) => [k, v])) });

module.exports = {
  // ─── HTTP servers ───
  'orders-service': { language: 'ts', files: {   // NestJS, global prefix, constant in the path
    'package.json': pkg('orders-service', { '@nestjs/common': '10', kafkajs: '2' }),
    'src/main.ts': "import { NestFactory } from '@nestjs/core';\nasync function bootstrap() { const app = await NestFactory.create(AppModule); app.setGlobalPrefix('api'); await app.listen(3000); }\nbootstrap();\n",
    'src/paths.ts': "export const PATHS = { ORDERS: 'orders' } as const;\n",
    'src/orders.controller.ts': `import { Controller, Get, Post } from '@nestjs/common';
import { PATHS } from './paths';
@Controller(PATHS.ORDERS)
export class OrdersController {
  @Get(':id') findOne() { return 1; }
  @Post() create() { return 1; }
}
`,
    'src/events.ts': `import { Kafka } from 'kafkajs';
import { Topics } from './topics';
const producer = new Kafka({ brokers: [] }).producer();
export async function publishCreated(o: any) { await producer.send({ topic: Topics.OrderCreated, messages: [{ value: o }] }); }
`,
    'src/topics.ts': "export enum Topics { OrderCreated = 'orders.created' }\n",
    // a mention that is not a use
    'src/notes.ts': "// producer.send({ topic: 'ghost.topic' })\nexport const help = \"call consumer.subscribe({ topic: 'ghost.topic' })\";\n",
    'test/fake.spec.ts': "import axios from 'axios';\nexport const t = () => axios.get('http://catalog/products/9');\n",
  } },
  catalog: { language: 'ts', files: {            // Express, routers in other files, mounted twice
    'package.json': pkg('catalog', { express: '4' }),
    'src/app.js': "const express = require('express');\nconst products = require('./products');\nconst makeStock = require('./stock');\nconst app = express();\napp.use('/v1/products', products);\napp.use('/v1/stock', makeStock({}));\napp.get('/health', (req, res) => res.send('ok'));\nmodule.exports = app;\n",
    'src/products.js': "const { Router } = require('express');\nconst router = Router();\nrouter.get('/:sku', getProduct);\nrouter.route('/').get(listProducts).post(addProduct);\nfunction getProduct(req, res) {}\nfunction listProducts(req, res) {}\nfunction addProduct(req, res) {}\nmodule.exports = router;\n",
    'src/stock.js': "const express = require('express');\nmodule.exports = function makeStock(deps) {\n  const r = express.Router();\n  r.put('/:sku/level', async (req, res) => { res.json(1); });\n  return r;\n};\n",
  } },
  billing: { language: 'java', files: {          // Spring: class prefix, context path, array of paths
    'src/main/resources/application.yml': 'server:\n  port: 8080\n  servlet:\n    context-path: /billing\nspring:\n  application:\n    name: billing-svc\norders:\n  base-url: ${ORDERS_URL:http://orders-service:3000}\n',
    'src/main/java/x/InvoiceController.java': `package x;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping(path = InvoiceController.BASE)
public class InvoiceController {
  static final String BASE = "/invoices";
  private final InvoiceService service;
  @GetMapping("/{id}") public Invoice get(@PathVariable String id) { return service.find(id); }
  @RequestMapping(value = {"/search", "/find"}, method = RequestMethod.POST) public Invoice search() { return null; }
}
`,
    'src/main/java/x/InvoiceService.java': `package x;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.web.client.RestTemplate;
public class InvoiceService {
  @Value("\${orders.base-url}") private String ordersUrl;
  private RestTemplate rest;
  public Invoice find(String id) { return rest.getForObject(ordersUrl + "/api/orders/" + id, Invoice.class); }
  @KafkaListener(topics = "orders.created", groupId = "billing") public void onOrder(String m) { create(m); }
  void create(String m) {}
  Object window(long key, long from) { return fetch(key, from); }
  Object guard() { return new RequestMatcher(HttpMethod.PUT, "/orders/fence"); }
  void stripe() { rest.postForObject("https://api.stripe.com/v1/charges", null, String.class); }
}
`,
    'src/main/java/x/StockClient.java': `package x;
import org.springframework.web.reactive.function.client.WebClient;
public class StockClient {
  private final WebClient web = WebClient.builder().baseUrl("http://catalog:8080/v1").build();
  Object level(String sku) { return web.put().uri("/stock/{sku}/level", sku).retrieve(); }
}
`,
  } },
  shipping: { language: 'go', files: {           // chi groups, router passed to a function, net/http patterns
    'go.mod': 'module example.com/shipping\nrequire github.com/segmentio/kafka-go v0.4\n',
    'main.go': `package main
import ("net/http"; "os"; "fmt"; "github.com/go-chi/chi/v5"; "example.com/shipping/api")
func main() {
  r := chi.NewRouter()
  r.Route("/v2", func(r chi.Router) { api.Register(r) })
  mux := http.NewServeMux()
  mux.HandleFunc("GET /labels/{id}", label)
  http.ListenAndServe(":80", r)
}
func label(w http.ResponseWriter, q *http.Request) {}
func invoice(id string) { url := fmt.Sprintf("%s/billing/invoices/%s", os.Getenv("BILLING_URL"), id); http.Get(url) }
func order(id string) { req, _ := http.NewRequest(http.MethodPost, "http://orders-service/api/orders", nil); http.DefaultClient.Do(req) }
`,
    'api/routes.go': `package api
import ("github.com/go-chi/chi/v5"; "net/http")
func Register(r chi.Router) { r.Get("/shipments/{id}", getShipment) }
func getShipment(w http.ResponseWriter, q *http.Request) {}
`,
    'events/consumer.go': `package events
import "github.com/segmentio/kafka-go"
const topic = "orders.created"
func Read() { r := kafka.NewReader(kafka.ReaderConfig{Brokers: nil, Topic: topic}); r.Close() }
func Sent() { w := &kafka.Writer{Topic: "shipments.sent"}; w.Close() }
`,
  } },
  notifier: { language: 'python', files: {       // FastAPI with included router, Kafka consumer, requests session
    'pyproject.toml': '[project]\ndependencies = ["fastapi", "aiokafka"]\n',
    'app/main.py': 'from fastapi import FastAPI\nfrom app.routers import templates\n\napp = FastAPI()\napp.include_router(templates.router, prefix="/notify")\n\n@app.get("/health")\ndef health():\n    return {}\n',
    'app/routers/__init__.py': '',
    'app/routers/templates.py': 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/templates")\n\n@router.get("/{name}")\nasync def get_template(name: str):\n    return render(name)\n\ndef render(name):\n    return name\n',
    'app/consumer.py': 'from aiokafka import AIOKafkaConsumer\nTOPIC = "shipments.sent"\n\nasync def consume():\n    consumer = AIOKafkaConsumer(TOPIC, group_id="n")\n    async for m in consumer:\n        handle(m)\n\ndef handle(m):\n    pass\n',
    'app/clients.py': 'import os\nimport httpx\nSHIPPING_URL = os.environ["SHIPPING_URL"]\n\nclass ShippingClient:\n    def __init__(self):\n        self.http = httpx.AsyncClient(base_url=SHIPPING_URL)\n\n    async def shipment(self, sid):\n        return await self.http.get(f"/v2/shipments/{sid}")\n\ndef cached(cache):\n    return cache.get("/v2/shipments/1")\n\ndef cleaned(self, raw):\n    values = self.clean(raw, url="http://shipping/x")\n    return values.get("tracking_number")\n',
  } },
  web: { language: 'ts', files: {                // browser app: client with a base address in another file, relative calls
    'package.json': pkg('web', { axios: '1' }),
    '.env': 'NOTIFIER_URL=http://notifier:8000\n',
    'src/http.ts': "import axios from 'axios';\nexport const catalogApi = axios.create({ baseURL: process.env.CATALOG_URL });\nexport const notifier = axios.create({ baseURL: `${process.env.NOTIFIER_URL}/notify` });\n",
    'src/sdk.ts': "import { Sdk } from 'some-sdk';\nexport const sdk = new Sdk({ baseUrl: '/', debug: false });\n",
    'src/api.ts': `import { catalogApi, notifier } from './http';
import { sdk } from './sdk';
export const loadProduct = (sku: string) => catalogApi.get(\`/v1/products/\${sku}\`);
export const loadTemplate = (n: string) => notifier.get('/templates/' + n);
export async function placeOrder(o: any) { return fetch('/api/orders', { method: 'POST', body: JSON.stringify(o) }); }
export function ping() { return fetch('/health'); }
export function dynamic(url: string) { return fetch(url); }
export const drop = (id: string) => sdk.admin.upload.delete(id);
`,
  } },
  storefront: { language: 'ruby', files: {       // Rails routes and Faraday
    'Gemfile': "gem 'rails'\ngem 'faraday'\ngem 'bunny'\n",
    'config/routes.rb': "Rails.application.routes.draw do\n  namespace :shop do\n    resources :carts, only: [:show]\n  end\nend\n",
    'app/controllers/shop/carts_controller.rb': "class Shop::CartsController\n  def show\n    Catalog.new.product(1)\n  end\nend\n",
    'app/services/catalog.rb': "require 'faraday'\nclass Catalog\n  def conn\n    @conn = Faraday.new(url: ENV.fetch('CATALOG_URL', 'http://catalog'))\n  end\n\n  def product(sku)\n    @conn.get(\"/v1/products/#{sku}\")\n  end\nend\n",
    'app/services/mailer.rb': "require 'bunny'\nclass Mailer\n  def send_mail(m)\n    channel = Bunny.new.create_channel\n    exchange = channel.topic('mail')\n    exchange.publish(m, routing_key: 'mail.welcome.nl')\n  end\nend\n",
  } },
  mailer: { language: 'java', files: {           // RabbitMQ listener bound to the exchange
    'pom.xml': '<project><groupId>x</groupId><artifactId>mailer</artifactId><dependencies><dependency><groupId>org.springframework.amqp</groupId><artifactId>spring-rabbit</artifactId></dependency></dependencies></project>',
    'src/main/java/x/MailListener.java': `package x;
import org.springframework.amqp.rabbit.annotation.*;
public class MailListener {
  @RabbitListener(bindings = @QueueBinding(value = @Queue("welcome-mail"), exchange = @Exchange(value = "mail", type = "topic"), key = "mail.welcome.#"))
  public void welcome(String m) {}
}
`,
  } },
  // ─── gRPC: definition in its own repo, Go server, TypeScript, Java and Python clients ───
  protos: { language: null, files: { 'inventory.proto': 'syntax = "proto3";\npackage shop.inventory.v1;\n// service Ghost {}\nservice Inventory {\n  rpc Reserve (Req) returns (Res) {}\n}\n' } },
  inventory: { language: 'go', files: {
    'go.mod': 'module example.com/inventory\n',
    'server.go': 'package main\nimport ("google.golang.org/grpc"; pb "example.com/protos/inventory")\ntype server struct{}\nfunc main() { s := grpc.NewServer(); pb.RegisterInventoryServer(s, &server{}) }\nfunc (s *server) Reserve() {}\n',
  } },
  checkout: { language: 'ts', files: {
    'package.json': pkg('checkout', { '@grpc/grpc-js': '1', '@aws-sdk/client-sqs': '3', '@apollo/client': '3' }),
    'src/inventory.ts': "import * as grpc from '@grpc/grpc-js';\nimport { InventoryClient } from './gen/inventory_grpc_pb';\nexport function connect() { return new InventoryClient('inventory:50051', grpc.credentials.createInsecure()); }\n",
    'src/queue.ts': "import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';\nconst sqs = new SQSClient({});\nexport async function pay(p: any) { await sqs.send(new SendMessageCommand({ QueueUrl: 'https://sqs.eu-west-1.amazonaws.com/123/payments-in', MessageBody: p })); }\nexport async function refund(p: any) { await sqs.send(new SendMessageCommand({ QueueUrl: process.env.REFUND_REQUESTS_QUEUE_URL, MessageBody: p })); }\n",
    'src/reviews.ts': "import { gql } from '@apollo/client';\nexport const REVIEWS = gql`query Reviews($sku: ID!) { all: reviewsFor(sku: $sku, first: 3) { id author { name } } ...F }`;\nexport const ADD = gql`\n  mutation { addReview(input: { stars: 5 }) { id } }\n`;\n",
    // a client's copy of the schema offers nothing
    'schema.graphql': 'type Query { reviewsFor(sku: ID!): [Review!]! }\ntype Review { id: ID! }\n',
  } },
  payments: { language: 'python', files: {
    'requirements.txt': 'boto3\ngrpcio\n',
    'worker.py': 'import os\nimport boto3\nimport grpc\nimport inventory_pb2_grpc\nsqs = boto3.client("sqs")\n\ndef poll():\n    return sqs.receive_message(QueueUrl="https://sqs.eu-west-1.amazonaws.com/123/payments-in")\n\ndef poll_refunds():\n    return sqs.receive_message(QueueUrl=os.environ["REFUND_REQUESTS_QUEUE_URL"])\n\ndef reserve():\n    stub = inventory_pb2_grpc.InventoryStub(grpc.insecure_channel("inventory:50051"))\n    return stub.Reserve(1)\n',
  } },
  reviews: { language: 'java', files: {          // Spring GraphQL
    'pom.xml': '<project><groupId>x</groupId><artifactId>reviews</artifactId><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-graphql</artifactId></dependency></dependencies></project>',
    'src/main/resources/graphql/schema.graphqls': 'type Query {\n  "reviews of a product"\n  reviewsFor(sku: ID!, first: Int = 10): [Review!]!\n}\ntype Mutation { addReview(input: NewReview!): Review }\ntype Review { id: ID! author: Author }\n',
    'src/main/java/x/ReviewController.java': `package x;
import org.springframework.graphql.data.method.annotation.*;
public class ReviewController {
  @QueryMapping public Object reviewsFor(@Argument String sku) { return null; }
  @MutationMapping(name = "addReview") public Object add(@Argument Object input) { return null; }
}
`,
  } },
  legacy: { language: 'java', files: {           // only documented by an OpenAPI file
    'openapi.yaml': 'openapi: 3.0.1\ninfo:\n  title: Loyalty\nservers:\n  - url: https://loyalty.internal/rest\npaths:\n  /members/{id}/points:\n    parameters:\n      - name: id\n    get:\n      operationId: points\n',
    'src/main/java/x/Main.java': 'package x;\npublic class Main { public static void main(String[] a) { } }\n',
  } },
  portal: { language: 'ts', files: {             // Next.js: routes are files; the whole address of one call is a setting
    'package.json': pkg('portal', { next: '14', axios: '1' }),
    'pages/api/cart/[cartId].ts': "const handler = async (req: any, res: any) => { res.json(1); };\nexport default withLogging(handler);\nfunction withLogging(h: any) { return h; }\n",
    'src/app/(shop)/api/quotes/route.ts': "export async function GET() { return new Response('1'); }\nexport async function POST() { return new Response('1'); }\n",
    'lib/send.ts': "import axios from 'axios';\nexport const addToCatalog = (p: any) => axios.post(process.env.CATALOG_URL!, p);\nexport const unknownPlace = (p: any) => axios.post(process.env.WAREHOUSE_URL!, p);\n",
  } },
  kiosk: { language: 'python', files: {          // the address comes from a helper function
    'requirements.txt': 'requests\n',
    'kiosk.py': 'import os\nimport requests\n\ndef portal_base():\n    return os.getenv("PORTAL_URL", "http://portal:3000")\n\ndef cart(cid):\n    return requests.get(portal_base() + f"/api/cart/{cid}")\n',
  } },
  mobile: { language: 'kotlin', files: {         // Retrofit
    'build.gradle.kts': 'dependencies { implementation("com.squareup.retrofit2:retrofit:2.9.0") }\n',
    'src/main/kotlin/x/Api.kt': 'package x\nimport retrofit2.http.GET\nimport retrofit2.http.Path\ninterface LoyaltyApi {\n  @GET("rest/members/{id}/points") suspend fun points(@Path("id") id: String): Points\n}\n',
  } },
  // ─── Mobile apps and a Rails service with nested, shared and split routes ───
  community: { language: 'ruby', files: {
    'Gemfile': "gem 'rails'\n",
    'config/routes.rb': `Rails.application.routes.draw do
  concern :flaggable do
    member { post :flag }
  end
  namespace :admin do
    resources :posts, only: :index
  end
  get '/old', to: redirect('/new')
  draw(:api)
end
`,
    'config/routes/api.rb': `namespace :api do
  scope path: 'v2', module: :v2 do
    resources :posts, only: %i(index show update), concerns: :flaggable do
      resource :pin, only: [:create, :destroy]
      get :recent, on: :collection
      scope module: :posts do
        resources :replies, only: :index, controller: :post_replies
      end
    end
    with_options only: [:index] do
      resources :badges, path: 'badge-list'
    end
    match 'sync', via: [:get, :post], to: 'sync#run'
  end
end
`,
    'app/controllers/api/v2/posts_controller.rb': "class Api::V2::PostsController\n  def index; end\n  def show; end\n  def flag; end\nend\n",
    'app/controllers/api/v2/pins_controller.rb': "module Api\n  module V2\n    class PinsController\n      def create; end\n    end\n  end\nend\n",
  } },
  ios: { language: 'swift', extra: ['objc'], files: {
    'App/Api.swift': `import Foundation
let url = URL(string: "https://elsewhere.example/api/v2/badge-list")!
enum Api {
  static func root(host: String) -> URL { return URL(string: "https://" + host + "/api/v2/")! }
  static func post(host: String, id: String) -> URL {
    let part = "posts/" + id
    return root(host: host).appendingPathComponent(part)
  }
}
class Client {
  func pin(host: String, id: String) async throws {
    var request = URLRequest(url: Api.post(host: host, id: id).appendingPathComponent("pin"))
    request.httpMethod = "POST"
    let (data, _) = try await URLSession.shared.data(for: request)
  }
  func badges() { AF.request("\\(Config.host)/api/v2/badge-list", method: .get).response { r in print(r) } }
  func flag(id: String) { api.post("/api/v2/posts/\\(id)/flag") }
  func any(url: URL) { let r = URLRequest(url: url); run(r) }
  func cached(id: String) { cache.get("posts") }
}
`,
    'App/PostsTarget.swift': `import Moya
enum PostsTarget { case list, one(id: String), change(id: String) }
extension PostsTarget: TargetType {
  var baseURL: URL { URL(string: "https://community/api/v2")! }
  var path: String {
    switch self {
    case .list: return "/posts"
    case .one(let id), .change(let id): return "/posts/\\(id)"
    }
  }
  var method: Moya.Method {
    switch self {
    case .change: return .patch
    default: return .get
    }
  }
}
struct Menu { let path = "/api/v2/posts"; let title = "x" }
`,
  } },
  'ios-legacy': { language: 'objc', files: {
    'Api.m': `#define SYNC @"/api/v2/sync"
@implementation Api
- (void)sync { [self.manager POST:SYNC parameters:nil success:nil failure:nil]; }
- (void)replies:(NSString *)pid {
  NSString *path = [NSString stringWithFormat:@"%@/api/v2/posts/%@/replies", self.host, pid];
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:path]];
  [self run:req];
}
@end
`,
  } },
  android: { language: 'java', files: {          // one class for each request
    'app/ApiRequest.java': 'package x;\npublic abstract class ApiRequest<T> {\n  public ApiRequest(HttpMethod m, String path) { }\n  protected String getPathPrefix() { return "/api/v2"; }\n}\n',
    'app/GetPosts.java': 'package x;\npublic class GetPosts extends ApiRequest<Post> {\n  public GetPosts() { super(HttpMethod.GET, "/posts"); }\n}\n',
  } },
  'android-kt': { language: 'kotlin', files: {   // the prefix is not known, so other calls of the app decide between /admin and /api/v2
    'app/Requests.kt': 'package x\nclass Posts : CommunityRequest<Post>(Method.GET, "/posts")\nclass Flag(id: String) : CommunityRequest<Post>(Method.POST, "/posts/$id/flag")\nclass Recent : CommunityRequest<Post>(Method.GET, "/posts/recent")\nclass Word : CommunityRequest<Post>(Method.GET, "/oauth/recent")\n',
  } },
};
