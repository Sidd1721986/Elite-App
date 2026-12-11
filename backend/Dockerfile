FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src

# Copy project file first so restore is a distinct cached layer.
# Lock file is regenerated on restore and committed after first CI run.
COPY ["EliteApp.API.csproj", "packages.lock.json", "./"]
RUN dotnet restore "EliteApp.API.csproj" --locked-mode

# Copy source and publish in one step (avoids redundant restore and extra build layer).
COPY . .
RUN dotnet publish "EliteApp.API.csproj" -c Release -o /app/publish --no-restore

# ── Runtime image ─────────────────────────────────────────────────────────────
FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS base
WORKDIR /app
EXPOSE 5260

# Run as a non-root user (principle of least privilege).
# mcr.microsoft.com/dotnet/aspnet is Debian-based; use groupadd/useradd (not Alpine addgroup/adduser).
RUN groupadd --system appgroup \
 && useradd --system --gid appgroup --no-create-home --shell /usr/sbin/nologin appuser

# Copy read-only binaries in a single layer (--chown/--chmod avoids duplicating the publish layer).
COPY --from=build --chown=root:appgroup --chmod=555 /app/publish .

RUN mkdir -p /app/wwwroot/uploads && chown -R appuser:appgroup /app/wwwroot/uploads

USER appuser

ENV ASPNETCORE_HTTP_PORTS=5260 \
    DOTNET_GCHeapHardLimitPercent=75 \
    DOTNET_EnableDiagnostics=0

# Health check using bash /dev/tcp (aspnet runtime image does not ship wget/curl).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bash -c 'exec 3<>/dev/tcp/127.0.0.1/5260 && printf "GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n" >&3 && head -n1 <&3 | grep -q "200"' || exit 1

ENTRYPOINT ["dotnet", "EliteApp.API.dll"]
