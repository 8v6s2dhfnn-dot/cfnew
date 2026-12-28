# cfnew-node / gcp

给 Google Cloud Run 用的独立版本。一个 Node 进程，只依赖 `ws`，同一端口同时提供 VLESS + WS 和 VLESS + XHTTP，不带优选列表，只出原生域名节点。

同一端口靠首字节嗅探同时接 HTTP/1.1 和明文 HTTP/2，默认配置和开了 `--use-http2` 的 Cloud Run 都能跑。

## 一键部署提示词

切到 Antigravity 的 **Remote Agents** 会话，直接复制下面这段发出去即可。首次使用只需按页面卡片点一次 Google Cloud OAuth 授权和 Starter Tier 条款确认，其余步骤会自动跑完：

```text
请帮我把 GitHub 仓库 https://github.com/byJoey/cfnew-node 里的 gcp/ 子目录原样部署到 Google Cloud Run。不要先出计划或中途询问我的意见，所有选项按下面默认值直接拍板并一口气执行到验收完成：

预设决策（全部直接执行，不要反问确认）：
- 项目选择：直接使用免绑卡的 Google Cloud Starter Tier 项目（如尚未开通且无需前端手动勾选则直接创建；仅在系统强制弹出 OAuth 或 Terms of Service 卡片时暂停等我点击，点完后自动继续）。
- 后端服务：不创建 Cloud Firestore、不配置 Firebase Authentication、不启用其他多余 API。
- 服务命名：完全随机生成（例如 8–12 位小写字母和数字组合，以小写字母开头，不带任何固定前缀或敏感词；若重名自动重新随机）。
- 部署区域：使用 Starter Tier 默认分配区域，不要询问区域选择。
- 环境变量 u：自动生成一个标准小写 UUIDv4，不要让我提供。
- 自定义域名：完全随机生成一个 8–16 位可用的 .cloud.run 二级子域名（仅小写字母、数字和连字符，以字母开头、字母或数字结尾，避开 admin/api/auth/cloud/gcp/google/www 等保留词，不带固定前缀），如被占用自动重新随机重试，直到映射成功，不要停下来让我挑名字。
- 代码保护：禁止修改 gcp/server.js 的任何业务逻辑。

执行步骤：
1. 克隆 https://github.com/byJoey/cfnew-node，只使用 gcp/ 目录作为部署目录，不要包含仓库根目录或 argo/。
2. 在 gcp/ 目录内执行 npm install --omit=dev，确认 node_modules/ 已生成且未被 .gcloudignore 忽略，以适配 Starter Tier 的 --no-build 直接上传。
3. 使用 Cloud Run 默认配置（HTTP/1.1，严禁开启 --use-http2）部署服务，允许未认证公网访问，注入环境变量：
   - u=<自动生成的 UUID>
   - KEEPALIVE_SEC=240
4. 部署完成后立即自动映射上面随机生成的 .cloud.run 二级子域名。
5. 等待 10 秒让边缘路由生效，自动执行验收（若前几次遇到短暂 404，间隔 5 秒重试最多 3 次）：
   - GET https://<映射的 .cloud.run 域名>/health -> 返回 HTTP 200 且内容为 ok
   - GET https://<映射的 .cloud.run 域名>/<UUID>/sub?target=raw -> 返回 HTTP 200 且包含 ws 和 xhttp 两条链接
6. 验收通过后直接输出最终结果清单：
   - 自定义 .cloud.run 地址与默认 Cloud Run 地址
   - 自动生成的 UUID
   - 订阅页地址：https://<域名>/<UUID>
   - 通用订阅地址：https://<域名>/<UUID>/sub
   - 原始链接（WS 与 XHTTP）
```

## 手动部署到 Cloud Run

在 `gcp/` 目录里直接跑 `gcloud run deploy`：

```bash
gcloud run deploy my-service \
  --source . \
  --region asia-southeast1 \
  --allow-unauthenticated \
  --set-env-vars "u=$(uuidgen | tr '[:upper:]' '[:lower:]')" \
  --timeout=300
```

不要加 `--use-http2`。实测开了 `--use-http2` 会把 WebSocket 握手弄断，默认配置下 WS 和 XHTTP 的全部模式都能直接跑通。

如果走 `--no-build` 直传预构建目录，先在本地 `gcp/` 里跑一遍 `npm install --omit=dev`，`.gcloudignore` 已保留 `node_modules/`。

## 订阅

打开 `https://<域名>/<UUID>` 查看全部地址：

- `https://<域名>/<UUID>/sub`：base64，含 WS 和 XHTTP 两条原生节点，给 v2rayN、Shadowrocket、Xray 用
- `https://<域名>/<UUID>/sub?target=raw`：明文链接，可追加 `&mode=packet-up`、`stream-up`、`stream-one` 或 `auto` 切换 XHTTP 模式
- `https://<域名>/<UUID>/sub?target=clash`：Clash / mihomo 配置，只含 WS
- `https://<域名>/<UUID>/sub?target=singbox`：sing-box 配置，只含 WS

WS 默认路径 `/?ed=2048`，XHTTP 默认路径 `/xhttp`，同时兼容 `packet-up`、`stream-up` 和 `stream-one`。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `u` | 必填，你的 UUID，写成 `UUID` 也认 |
| `PORT` | 监听端口，默认读 Cloud Run 注入值，没有就用 `8080` |
| `WS_PATH` | WebSocket 路径，默认 `/` |
| `XHTTP_PATH` | XHTTP 路径，默认 `/xhttp` |
| `XHTTP_MODE` | 订阅里 XHTTP 节点的默认模式，默认 `auto` |
| `SUB_HOST` | 订阅里写的域名，默认从请求头自动提取 |
| `KEEPALIVE_SEC` | 内部定时请求 `/health` 保活的间隔秒数，默认 `240`（填 `0` 或 `no` 关闭） |
| `KEEPALIVE_URL` | 手动指定保活请求地址，默认用 `https://<SUB_HOST 或首访域名>/health` |

## 测过什么

2026-12-28 在 Google Cloud Run `asia-southeast1` 新加坡实测，客户端用日本 VPS 上的官方 `Xray v26.12.22`，分别测了 Cloud Run 默认配置和开启 `--use-http2` 两个实例。

默认配置下，五种方式全部 `generate_204` 通过，出口均为 `34.96.48.83`，单线程从 Cloudflare 测速点下载 20MB 和上传 512KB 结果如下：

| 传输方式 | 204 耗时 | 20MB 下载 | 512KB 上传 |
| --- | --- | --- | --- |
| WS (`/?ed=2048`) | 0.30s | 12.79 MB/s | 0.80s |
| XHTTP `packet-up` | 0.31s | 11.77 MB/s | 0.74s |
| XHTTP `stream-up` | 0.37s | 12.69 MB/s | 0.65s |
| XHTTP `stream-one` | 0.20s | 12.55 MB/s | 0.64s |
| XHTTP `auto` | 0.38s | 11.01 MB/s | 未单测 |

开启 `--use-http2` 后，XHTTP 四种模式仍全通，下载 10.13 至 12.84 MB/s，但 WS 握手直接失败。

未测项：v2rayN、Shadowrocket、Clash、sing-box 图形客户端未逐个实测；UDP 除 53 端口 DNS 外未转发；长连接超过 Cloud Run `--timeout` 后的重连表现未测。

## 已知限制与条款提醒

- Google Cloud Starter Tier 附加条款第 4.4(c) 条明文禁止把 Starter Tier 用作开放代理、匿名网络网关或公开 VPN 隧道。请不要在免绑卡 Starter Tier 上长期跑代理节点，测试完及时删除服务。
- Cloud Run 无流量时默认节流 CPU 并缩容到 0。内置保活默认每 240 秒请求一次自身公网 `/health`（Google Frontend 会拦截 `/healthz` 返 404，所以不用 `/healthz`），但在请求结束后 CPU 被节流时不能保证每次都按时触发；一旦真保活成 24 小时常驻，也会超出 Cloud Run 每月 180,000 vCPU-秒免费额度（Starter Tier 也可能触及限额或条款 4.4(d)(iii)），不需要的话设 `KEEPALIVE_SEC=0` 关掉。
