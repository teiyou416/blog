# 首页 agent 后端

首页 "About me" 上方那个终端的后端。只有一个接口 `POST /api/chat`：把访客的问题连同站点内容交给 Gemini，再把回答流式返回。

```
浏览器 (assets/js/agent.js)
   │ POST /api/chat {lang, messages}      ← text/event-stream
nginx   location /api/ → 127.0.0.1:8787
   │
site-agent（本目录，Go 标准库，无第三方依赖）
   │ system prompt = 规则 + /var/www/portfolio/llms.txt
Gemini API
```

- 知识库是仓库根目录的 `llms.txt`，由 Jekyll 从 `_data`、`_news`、`_publications` 生成，随站点一起部署。后端发现文件变化会自动重读，所以更新简历不需要重启后端。
- system prompt 只在服务端拼接。浏览器只能发 `user` / `assistant` 两种消息，所以这个接口不能被当成通用的 Gemini 代理。
- `/projects` 和 `/experience` 会作为预设问题发给模型，由它写一段介绍；`/help`、`/contact`、`/clear` 在浏览器里直接处理，不经过后端。
- 想让 agent 知道页面上没写的细节（比如实习做了什么），在 `_data/profile.yml` 的教育或工作条目、或 `_data/github_projects.yml` 的项目条目里加 `agent_note` 字段。它不显示在页面上，但会进入公开的 `/llms.txt`。

## 本地开发

```sh
# 终端 1：站点（改过 _config.yml 后需要重启 jekyll serve）
bundle exec jekyll serve

# 终端 2：后端
cd agent
GEMINI_API_KEY=你的key \
CONTEXT_FILE=../_site/llms.txt \
ALLOWED_ORIGINS=http://localhost:4000,http://127.0.0.1:4000 \
go run .
```

非 production 构建时，前端请求 `_config.yml` 里的 `agent.dev_endpoint`（`http://localhost:8787/api/chat`）。

测试：`go test ./...`（用假的 Gemini 上游，不需要 key）。

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `GEMINI_API_KEY` | 无，必填 | Gemini API key |
| `GEMINI_MODEL` | `gemini-flash-lite-latest` | 模型名，想换模型改这里 |
| `CONTEXT_FILE` | `/var/www/portfolio/llms.txt` | 知识库文件 |
| `ALLOWED_ORIGINS` | `https://teiyou416.ninja` | 允许调用的页面来源，逗号分隔 |
| `LISTEN_ADDR` | `127.0.0.1:8787` | 监听地址，只应监听本机 |
| `MAX_INPUT_CHARS` | `500` | 单条问题的最大字符数 |
| `MAX_MESSAGES` | `20` | 一次请求最多带多少条对话历史 |
| `MAX_OUTPUT_TOKENS` | `1024` | 单次回答的输出上限 |
| `RATE_PER_MINUTE` | `10` | 每个 IP 每分钟的提问数 |
| `RATE_PER_DAY` | `50` | 每个 IP 每天的提问数 |
| `RATE_GLOBAL_PER_DAY` | `1000` | 全站每天的提问数 |

`MAX_INPUT_CHARS` 如果改动，要同时改 `_includes/widgets/agent_terminal.html` 里的 `data-max-input` 和 `maxlength`。

## 服务器首次配置（只做一次）

以下命令在 Lightsail 上执行，`<deploy-user>` 是 GitHub Actions 用来 SSH 的那个用户。

1. 建目录，交给部署用户：

   ```sh
   sudo mkdir -p /opt/site-agent
   sudo chown <deploy-user>: /opt/site-agent
   ```

2. 写入 key（文件只有 root 可读）：

   ```sh
   sudo install -m 600 /dev/null /etc/site-agent.env
   sudoedit /etc/site-agent.env
   ```

   内容：

   ```
   GEMINI_API_KEY=你的key
   ```

3. 安装 systemd 单元（把 `agent/deploy/` 下的三个文件拷到服务器后）：

   ```sh
   sudo cp site-agent.service site-agent-restart.path site-agent-restart.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now site-agent-restart.path
   sudo systemctl enable site-agent.service
   ```

4. 把 `deploy/nginx-location.conf` 的内容贴进站点的 `server { }` 块，然后：

   ```sh
   sudo nginx -t && sudo systemctl reload nginx
   ```

5. 在 GitHub 上手动运行一次 "Deploy homepage agent to Lightsail" workflow 上传二进制。上传后 `site-agent-restart.path` 会自动重启服务，之后每次改动 `agent/` 并 push 都是如此，部署用户不需要 sudo。

   如果实例是 ARM 架构（`uname -m` 输出 `aarch64`），先在仓库的 Settings → Variables 里加 `AGENT_GOARCH=arm64`。

6. 验证：

   ```sh
   systemctl status site-agent
   curl -N -X POST https://teiyou416.ninja/api/chat \
     -H 'Origin: https://teiyou416.ninja' -H 'Content-Type: application/json' \
     -d '{"lang":"en","messages":[{"role":"user","text":"Who is this?"}]}'
   ```

   日志：`journalctl -u site-agent -f`。日志只记录 IP、结果和回答长度，不记录问题内容。

## 注意

- **限流依赖 `X-Real-IP`**。如果域名以后套了 Cloudflare 之类的代理，nginx 看到的 `$remote_addr` 会变成代理的 IP，所有访客会共用一个限额。那时要在 nginx 里用 `real_ip_header` 还原真实 IP。
- **限流计数在内存里**，服务重启会清零。
- **费用上限**：后端的每日总量限制是第一道防线，另外建议在 Google Cloud 里给这个项目设预算告警。
- **临时关闭**：把 `_config.yml` 里的 `agent.enabled` 改成 `false` 再部署站点，终端就不再显示。
