FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    jq \
    openssh-client \
    procps \
    python3 \
    tmux \
    && mkdir -p -m 755 /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# Install ttyd (x86_64 static binary)
RUN curl -fsSL "https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.x86_64" -o /usr/local/bin/ttyd \
    && chmod +x /usr/local/bin/ttyd

# Install cloudflared (x86_64 Linux binary)
RUN curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64" -o /usr/local/bin/cloudflared \
    && chmod +x /usr/local/bin/cloudflared

# Install Claude Code CLI, Supergateway, Filesystem MCP, and Tmux MCP globally
RUN npm install -g \
    @anthropic-ai/claude-code \
    supergateway \
    @modelcontextprotocol/server-filesystem \
    tmux-mcp

WORKDIR /app
COPY orchestration-control.mjs /app/orchestration-control.mjs
COPY preview-server.mjs /app/preview-server.mjs
COPY crew-secrets.mjs /app/crew-secrets.mjs
COPY gateway.mjs /app/gateway.mjs
COPY claude-hook.mjs /app/claude-hook.mjs
COPY claude-statusline.mjs /app/claude-statusline.mjs
COPY entrypoint.sh /app/entrypoint.sh
COPY cc-launch /usr/local/bin/cc-launch
RUN chmod +x /app/entrypoint.sh /app/claude-hook.mjs /app/claude-statusline.mjs /usr/local/bin/cc-launch

RUN mkdir -p /workspace
WORKDIR /workspace

# Persist Claude Code OAuth/session state (enables Remote Control), gh auth, and corhub-git-credential on /workspace across restarts
ENV XDG_CONFIG_HOME=/workspace/.config
ENV GIT_CONFIG_GLOBAL=/workspace/.config/git/config
ENV CLAUDE_CONFIG_DIR=/workspace/.config/claude

ENTRYPOINT ["/app/entrypoint.sh"]
