# サーバー版（画面なしで動くエンジン）の、Docker のイメージ。
# 作り方：  docker build -t multiaichat-server .
# 使い方：  docs/setup/server.md
#
# API キーは、イメージの中には入れない。動かすときに、環境変数か、秘密情報のファイルで渡す。

# ---- 1. エンジン（TypeScript）を、1つのファイルにまとめる ----
FROM node:22-bookworm-slim AS engine
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY app.config.json tsconfig.json vite.engine.config.ts ./
COPY src ./src
COPY catalog ./catalog
COPY providers ./providers
RUN npx vite build --config vite.engine.config.ts

# ---- 2. サーバー版の実行ファイルを作る ----
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock app.config.json ./
COPY .cargo ./.cargo
COPY crates ./crates
COPY catalog ./catalog
COPY providers ./providers
# デスクトップ版・スマホ版は、ここでは作らない（まとまりの一覧から、外しておく）
RUN sed -i 's/, "src-tauri"//; s/, "mobile\/src-tauri"//' Cargo.toml
COPY --from=engine /src/dist-engine ./dist-engine
RUN cargo build --release -p maic-server && cp src-tauri/target/release/maic-server /usr/local/bin/app-server

# ---- 3. 動かすためのイメージ ----
FROM debian:bookworm-slim
# git：作業用のコピー（worktree）に使う。bubblewrap・socat：Claude Code の囲い（隔離）に使う。ca-certificates：各社への通信に使う
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git bubblewrap socat \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 app \
    && mkdir -p /data /config \
    && chown app:app /data
COPY --from=build /usr/local/bin/app-server /usr/local/bin/app-server
# 管理者の権限では、動かさない（エージェントは、管理者の権限では起動しない）
USER app
VOLUME ["/data"]
# 直接つなぐ入口を使うときの口（既定の設定では、開かない。開くのは、設定ファイルで選んだときだけ）
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/app-server"]
CMD ["run", "--config", "/config/server.toml"]
