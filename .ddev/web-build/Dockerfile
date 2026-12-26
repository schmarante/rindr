ARG BASE_IMAGE
FROM $BASE_IMAGE

RUN sudo apt-get update

# 1. Install Bun and make it available for everyone
RUN curl -fsSL https://bun.sh/install | bash && \
    mv /root/.bun/bin/bun /usr/local/bin/bun && \
    chmod +x /usr/local/bin/bun

# 2. Install Claude Code through npm (avoids the permission problem)
RUN npm install -g @anthropic-ai/claude-code