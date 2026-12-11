using System.Threading.RateLimiting;
using EliteApp.API.Services.Email;
using EliteApp.API.Services.Sms;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.Extensions.Caching.Memory;
using Serilog;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using System.Diagnostics;
using HealthChecks.NpgSql;

var builder = WebApplication.CreateBuilder(args);

// appsettings.Local.json is gitignored — use it for local secrets (Twilio, SMTP passwords, etc.)
builder.Configuration.AddJsonFile("appsettings.Local.json", optional: true, reloadOnChange: false);
// BindAllInterfaces: listen on 0.0.0.0 so physical phones (same Wi‑Fi) can reach the API during dev.
// appsettings.Development.json sets Kestrel:BindAllInterfaces=true; omit or false for localhost-only.
// ── Application Insights — full HTTP + dependency telemetry ──────────────────
// Reads connection string from config or the standard env var
// APPLICATIONINSIGHTS_CONNECTION_STRING (set in Azure App Service / pipeline).
var aiConnectionString =
    builder.Configuration["ApplicationInsights:ConnectionString"]
    ?? Environment.GetEnvironmentVariable("APPLICATIONINSIGHTS_CONNECTION_STRING");

if (!string.IsNullOrEmpty(aiConnectionString))
{
    builder.Services.AddApplicationInsightsTelemetry(options =>
    {
        options.ConnectionString = aiConnectionString;
        options.EnableAdaptiveSampling      = true;   // keeps cost low at volume
        options.EnableQuickPulseMetricStream = true;  // Live Metrics stream in Azure portal
    });
}

// ── Serilog — structured logs → Console + Application Insights ───────────────
var serilogConfig = new LoggerConfiguration()
    // UseSerilog bypasses the appsettings "Logging" section, so per-request framework
    // noise must be filtered here or it floods Console/App Insights at Information level.
    .MinimumLevel.Information()
    .MinimumLevel.Override("Microsoft.AspNetCore", Serilog.Events.LogEventLevel.Warning)
    .MinimumLevel.Override("Microsoft.EntityFrameworkCore", Serilog.Events.LogEventLevel.Warning)
    .WriteTo.Console()
    .Enrich.FromLogContext()
    .Enrich.WithProperty("Application", "EliteApp.API")
    .Enrich.WithProperty("Environment", builder.Environment.EnvironmentName);

if (!string.IsNullOrEmpty(aiConnectionString))
{
    var telemetryConfig = new Microsoft.ApplicationInsights.Extensibility.TelemetryConfiguration
    {
        ConnectionString = aiConnectionString,
    };
    serilogConfig.WriteTo.ApplicationInsights(telemetryConfig, TelemetryConverter.Traces);
}

Log.Logger = serilogConfig.CreateLogger();
builder.Host.UseSerilog();

builder.WebHost.ConfigureKestrel((context, serverOptions) =>
{
    var bindAll = context.Configuration.GetValue("Kestrel:BindAllInterfaces", false)
        || context.HostingEnvironment.IsProduction();
    if (bindAll)
        serverOptions.ListenAnyIP(5260);
    else
        serverOptions.ListenLocalhost(5260);
});

// Add services to the container.
builder.Services.AddControllers()
    .AddJsonOptions(options =>
    {
        options.JsonSerializerOptions.PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase;
        options.JsonSerializerOptions.ReferenceHandler = System.Text.Json.Serialization.ReferenceHandler.IgnoreCycles;
    });
builder.Services.AddEndpointsApiExplorer();


// Response compression for smaller payloads over network
builder.Services.AddResponseCompression(options =>
{
    options.EnableForHttps = true;
    options.Providers.Add<BrotliCompressionProvider>();
    options.Providers.Add<GzipCompressionProvider>();
});
builder.Services.Configure<BrotliCompressionProviderOptions>(options =>
    options.Level = System.IO.Compression.CompressionLevel.Fastest);
builder.Services.Configure<GzipCompressionProviderOptions>(options =>
    options.Level = System.IO.Compression.CompressionLevel.Fastest);
builder.Services.AddMemoryCache(options => options.SizeLimit = 10_000);

// Services
builder.Services.AddSingleton<IEmailSender>(sp =>
{
    var cfg = sp.GetRequiredService<IConfiguration>();
    var env = sp.GetRequiredService<IHostEnvironment>();
    if (!string.IsNullOrWhiteSpace(cfg["Email:Smtp:Host"]))
        return new SmtpEmailSender(cfg, sp.GetRequiredService<ILogger<SmtpEmailSender>>());
    return new LoggingEmailSender(
        sp.GetRequiredService<ILogger<LoggingEmailSender>>(),
        env);
});
// Background queue for fire-and-forget notification email — keeps SMTP round-trips
// (seconds each) out of HTTP request handlers and the Stripe webhook path.
builder.Services.AddSingleton<EmailQueue>();
builder.Services.AddSingleton<IEmailQueue>(sp => sp.GetRequiredService<EmailQueue>());
builder.Services.AddHostedService<EmailDispatchService>();
builder.Services.AddHostedService<EliteApp.API.Services.TokenPurgeService>();
builder.Services.AddScoped<EliteApp.API.Services.IAuthService, EliteApp.API.Services.AuthService>();
builder.Services.AddHttpClient("social-jwks", c => c.Timeout = TimeSpan.FromSeconds(10));
builder.Services.AddSingleton<EliteApp.API.Services.Security.ISocialTokenVerifier, EliteApp.API.Services.Security.SocialTokenVerifier>();
builder.Services.AddSingleton<EliteApp.API.Services.Security.ITokenHasher, EliteApp.API.Services.Security.TokenHasher>();

// Upload storage. Container disk is ephemeral and per-instance, so Production must point at
// durable storage: either Azure Blob (Storage__BlobConnectionString) or — the zero-extra-cost
// default for this app — the App Service /home share (Storage__LocalPath=/home/data/uploads
// with WEBSITES_ENABLE_APP_SERVICE_STORAGE=true), which survives restarts and is shared
// across instances. Dev falls back to wwwroot/uploads.
var blobConnectionString = builder.Configuration["Storage:BlobConnectionString"]?.Trim();
var localStoragePath = builder.Configuration["Storage:LocalPath"]?.Trim();
if (builder.Environment.IsProduction()
    && string.IsNullOrWhiteSpace(blobConnectionString)
    && string.IsNullOrWhiteSpace(localStoragePath))
    throw new InvalidOperationException(
        "Production needs durable upload storage: set Storage__LocalPath (e.g. /home/data/uploads, requires " +
        "WEBSITES_ENABLE_APP_SERVICE_STORAGE=true) or Storage__BlobConnectionString.");
if (!string.IsNullOrWhiteSpace(blobConnectionString))
{
    var containerName = builder.Configuration["Storage:BlobContainer"] ?? "uploads";
    builder.Services.AddSingleton<EliteApp.API.Services.Storage.IFileStorage>(
        new EliteApp.API.Services.Storage.AzureBlobFileStorage(blobConnectionString, containerName));
}
else if (!string.IsNullOrWhiteSpace(localStoragePath))
{
    builder.Services.AddSingleton<EliteApp.API.Services.Storage.IFileStorage>(
        new EliteApp.API.Services.Storage.LocalFileStorage(localStoragePath));
}
else
{
    builder.Services.AddSingleton<EliteApp.API.Services.Storage.IFileStorage>(sp =>
        new EliteApp.API.Services.Storage.LocalFileStorage(Path.Combine(
            sp.GetRequiredService<IWebHostEnvironment>().WebRootPath ?? "wwwroot", "uploads")));
}

// Stripe payments. Secret key comes from env/Key Vault (prod) or appsettings.Local.json (dev) —
// never committed. Set globally once; fail closed in Production if missing.
var stripeSecret = builder.Configuration["Stripe:SecretKey"]?.Trim();
if (builder.Environment.IsProduction() && string.IsNullOrWhiteSpace(stripeSecret))
    throw new InvalidOperationException("Stripe:SecretKey must be configured in Production (set via App Service settings / Key Vault).");
if (!string.IsNullOrWhiteSpace(stripeSecret))
    Stripe.StripeConfiguration.ApiKey = stripeSecret;
builder.Services.AddScoped<EliteApp.API.Services.Stripe.IStripeService, EliteApp.API.Services.Stripe.StripeService>();

// SMS: uses Twilio when credentials are present; logs-only fallback otherwise so the
// app starts cleanly even without Twilio configured (e.g. local dev without credentials).
builder.Services.AddSingleton<ISmsService>(sp =>
{
    var cfg    = sp.GetRequiredService<IConfiguration>();
    var accountSid = cfg["Sms:Twilio:AccountSid"]?.Trim();
    var authToken  = cfg["Sms:Twilio:AuthToken"]?.Trim();
    var hasCreds = !string.IsNullOrWhiteSpace(accountSid)
                && !string.IsNullOrWhiteSpace(authToken)
                && !accountSid.StartsWith("SET_VIA_", StringComparison.OrdinalIgnoreCase)
                && !accountSid.StartsWith("YOUR_", StringComparison.OrdinalIgnoreCase)
                && !authToken.StartsWith("SET_VIA_", StringComparison.OrdinalIgnoreCase)
                && !authToken.StartsWith("YOUR_", StringComparison.OrdinalIgnoreCase);

    if (hasCreds)
    {
        var logger = sp.GetRequiredService<ILogger<ContactSmsService>>();
        return new ContactSmsService(cfg, logger);
    }

    // In production, log a warning so it's visible in App Service logs.
    var fallbackLogger = sp.GetRequiredService<ILogger<LoggingSmsService>>();
    fallbackLogger.LogWarning(
        "Sms:Twilio credentials not configured — SMS delivery disabled. " +
        "Set Sms__Twilio__AccountSid and Sms__Twilio__AuthToken in App Service Configuration.");
    return new LoggingSmsService(fallbackLogger);
});

builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = async (ctx, token) =>
    {
        ctx.HttpContext.Response.StatusCode = StatusCodes.Status429TooManyRequests;
        await ctx.HttpContext.Response.WriteAsJsonAsync(
            new { message = "Too many requests. Please try again later." },
            token);
    };
    options.AddPolicy("password-reset", httpContext =>
    {
        var ip = httpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        var path = httpContext.Request.Path.Value ?? "";
        var partition = $"{ip}:{path}";
        return RateLimitPartition.GetSlidingWindowLimiter(partition, _ => new SlidingWindowRateLimiterOptions
        {
            PermitLimit = 12,
            Window = TimeSpan.FromMinutes(15),
            SegmentsPerWindow = 3,
            QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
            QueueLimit = 0
        });
    });
    options.AddPolicy("auth-login", httpContext =>
    {
        var ip = httpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        return RateLimitPartition.GetSlidingWindowLimiter(ip, _ => new SlidingWindowRateLimiterOptions
        {
            PermitLimit = 30,
            Window = TimeSpan.FromMinutes(15),
            SegmentsPerWindow = 4,
            QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
            QueueLimit = 0
        });
    });
    // Messages: 120 reads per minute per authenticated user.
    options.AddPolicy("read-messages", httpContext =>
    {
        var userId = httpContext.User?.FindFirst("id")?.Value
                     ?? httpContext.Connection.RemoteIpAddress?.ToString()
                     ?? "anon";
        return RateLimitPartition.GetSlidingWindowLimiter(userId, _ => new SlidingWindowRateLimiterOptions
        {
            PermitLimit = 120,
            Window = TimeSpan.FromMinutes(1),
            SegmentsPerWindow = 4,
            QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
            QueueLimit = 0
        });
    });
    // SMS sending: 3 per user per hour. Without this, any authenticated user can loop the
    // phone-verification endpoint for SMS bombing or Twilio toll fraud.
    options.AddPolicy("sms-send", httpContext =>
    {
        var userId = httpContext.User?.FindFirst("id")?.Value
                     ?? httpContext.Connection.RemoteIpAddress?.ToString()
                     ?? "anon";
        return RateLimitPartition.GetSlidingWindowLimiter(userId, _ => new SlidingWindowRateLimiterOptions
        {
            PermitLimit = 3,
            Window = TimeSpan.FromHours(1),
            SegmentsPerWindow = 4,
            QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
            QueueLimit = 0
        });
    });
    // File uploads: 30 per user per hour. Each upload is up to 10 MB of durable storage,
    // so an unthrottled loop is a storage-cost and bandwidth amplifier.
    options.AddPolicy("file-upload", httpContext =>
    {
        var userId = httpContext.User?.FindFirst("id")?.Value
                     ?? httpContext.Connection.RemoteIpAddress?.ToString()
                     ?? "anon";
        return RateLimitPartition.GetSlidingWindowLimiter(userId, _ => new SlidingWindowRateLimiterOptions
        {
            PermitLimit = 30,
            Window = TimeSpan.FromHours(1),
            SegmentsPerWindow = 4,
            QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
            QueueLimit = 0
        });
    });
    // Message sending: 60 per user per minute keeps a scripted client from flooding
    // another user's inbox (and the Messages table).
    options.AddPolicy("send-message", httpContext =>
    {
        var userId = httpContext.User?.FindFirst("id")?.Value
                     ?? httpContext.Connection.RemoteIpAddress?.ToString()
                     ?? "anon";
        return RateLimitPartition.GetSlidingWindowLimiter(userId, _ => new SlidingWindowRateLimiterOptions
        {
            PermitLimit = 60,
            Window = TimeSpan.FromMinutes(1),
            SegmentsPerWindow = 4,
            QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
            QueueLimit = 0
        });
    });
    // Job creation: 20 per user per hour prevents runaway submission loops.
    options.AddPolicy("create-job", httpContext =>
    {
        var userId = httpContext.User?.FindFirst("id")?.Value
                     ?? httpContext.Connection.RemoteIpAddress?.ToString()
                     ?? "anon";
        return RateLimitPartition.GetSlidingWindowLimiter(userId, _ => new SlidingWindowRateLimiterOptions
        {
            PermitLimit = 20,
            Window = TimeSpan.FromHours(1),
            SegmentsPerWindow = 4,
            QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
            QueueLimit = 0
        });
    });
    // Payment creation: 20 per user per hour prevents Stripe API abuse.
    options.AddPolicy("payment-intent", httpContext =>
    {
        var userId = httpContext.User?.FindFirst("id")?.Value
                     ?? httpContext.Connection.RemoteIpAddress?.ToString()
                     ?? "anon";
        return RateLimitPartition.GetSlidingWindowLimiter(userId, _ => new SlidingWindowRateLimiterOptions
        {
            PermitLimit = 20,
            Window = TimeSpan.FromHours(1),
            SegmentsPerWindow = 4,
            QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
            QueueLimit = 0
        });
    });
});

if (!builder.Environment.IsDevelopment())
{
    builder.Services.Configure<ForwardedHeadersOptions>(options =>
    {
        options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
        options.ForwardLimit = 1;
        options.KnownIPNetworks.Clear();
        options.KnownProxies.Clear();
    });
}

// Add Entity Framework Core with PostgreSQL
var connectionString = builder.Configuration.GetConnectionString("DefaultConnection");
// Cap the pool per instance (Npgsql default is 100 — 2-3 instances would exhaust a small
// Azure Postgres max_connections) unless the connection string already sets it explicitly.
if (!string.IsNullOrWhiteSpace(connectionString))
{
    var csb = new Npgsql.NpgsqlConnectionStringBuilder(connectionString);
    if (!connectionString.Contains("Maximum Pool Size", StringComparison.OrdinalIgnoreCase)
        && !connectionString.Contains("MaxPoolSize", StringComparison.OrdinalIgnoreCase))
        csb.MaxPoolSize = 40;
    connectionString = csb.ConnectionString;
}
builder.Services.AddDbContext<EliteApp.API.Data.AppDbContext>(options =>
    options.UseNpgsql(connectionString, npgsql =>
        // Azure Postgres drops connections during maintenance/failover; without retry
        // one blip becomes a 500 storm under load.
        npgsql.EnableRetryOnFailure(maxRetryCount: 3, maxRetryDelay: TimeSpan.FromSeconds(5), errorCodesToAdd: null)));

// Health Checks — uses the registered NpgSql package (async, pooled connection)
// instead of the former raw-connection + synchronous Open() that blocked the thread pool.
builder.Services.AddHealthChecks()
    .AddNpgSql(connectionString!, name: "Postgres")
    .AddCheck("Memory", () =>
    {
        var used = Environment.WorkingSet / 1024 / 1024;
        return used < 1024 ? HealthCheckResult.Healthy() : HealthCheckResult.Degraded();
    });

static string ResolveJwtSigningKey(IConfiguration configuration, IHostEnvironment environment)
{
    var key = configuration["Jwt:Key"]?.Trim() ?? string.Empty;
    if (environment.IsProduction())
    {
        if (string.IsNullOrEmpty(key))
            throw new InvalidOperationException("Jwt:Key must be configured in Production (minimum 32 characters).");
        if (key.Length < 32)
            throw new InvalidOperationException("Jwt:Key must be at least 32 characters in Production.");
        // Fail closed: reject the committed placeholder / known dev keys so an unset
        // env var can never silently sign Production tokens with a publicly-known secret.
        if (key.Contains("REPLACE_", StringComparison.OrdinalIgnoreCase) ||
            key.Contains("CHANGE_ME", StringComparison.OrdinalIgnoreCase) ||
            key.Contains("dev-only", StringComparison.OrdinalIgnoreCase) ||
            key == "supersecretsupersecretsupersecret123!")
            throw new InvalidOperationException("Jwt:Key is set to a placeholder/dev value. Set a unique strong secret from env/Key Vault in Production.");
        return key;
    }

    // Non-production: only the Development environment may use the throwaway fallback.
    // Staging / any other environment must supply a real key (prevents token forgery there too).
    if (string.IsNullOrWhiteSpace(key))
    {
        if (environment.IsDevelopment())
            return "supersecretsupersecretsupersecret123!";
        throw new InvalidOperationException("Jwt:Key must be configured for this environment.");
    }
    return key;
}

if (builder.Environment.IsProduction())
{
    var cs = builder.Configuration.GetConnectionString("DefaultConnection");
    if (string.IsNullOrWhiteSpace(cs))
        throw new InvalidOperationException("ConnectionStrings:DefaultConnection must be set in Production.");

    var pepper = builder.Configuration["PasswordReset:Pepper"]?.Trim() ?? string.Empty;
    if (string.IsNullOrEmpty(pepper) ||
        pepper.Contains("REPLACE_", StringComparison.OrdinalIgnoreCase) ||
        pepper.Contains("CHANGE_ME", StringComparison.OrdinalIgnoreCase))
        throw new InvalidOperationException("PasswordReset:Pepper must be set to a strong secret in Production.");

    var allowedHosts = builder.Configuration["AllowedHosts"]?.Trim() ?? string.Empty;
    if (allowedHosts == "*" || string.IsNullOrWhiteSpace(allowedHosts))
        throw new InvalidOperationException(
            "AllowedHosts must list your API hostname(s) in Production (semicolon-separated), e.g. \"api.example.com;your-api.azurewebsites.net\". Wildcard * is not allowed.");
}

// Issue time of the presented token: the "iat" claim, falling back to the token's nbf.
// Null when the token carries neither — the caller treats that as "cannot prove it was issued
// after the password reset" and rejects it.
static DateTime? ResolveTokenIssuedAt(Microsoft.AspNetCore.Authentication.JwtBearer.TokenValidatedContext context)
{
    var iat = context.Principal?.FindFirst("iat")?.Value;
    if (long.TryParse(iat, out var unixSeconds))
        return DateTimeOffset.FromUnixTimeSeconds(unixSeconds).UtcDateTime;

    var validFrom = context.SecurityToken?.ValidFrom;
    return validFrom is null || validFrom == DateTime.MinValue ? null : validFrom;
}

var jwtKey = ResolveJwtSigningKey(builder.Configuration, builder.Environment);

// Issuer and audience are read from config (default: "EliteApp").
// Override via Jwt:Issuer / Jwt:Audience in appsettings or environment variables.
var jwtIssuer   = builder.Configuration["Jwt:Issuer"]?.Trim()   is { Length: > 0 } iss ? iss : "EliteApp";
var jwtAudience = builder.Configuration["Jwt:Audience"]?.Trim() is { Length: > 0 } aud ? aud : "EliteApp";

// Single source of truth for the signing key, issuer, and audience — used both here
// (JWT validation middleware) and in AuthService (token generation).  Eliminates the old
// bifurcated code path that had a hard-coded fallback key inside AuthService.
builder.Services.AddSingleton(new EliteApp.API.Services.JwtSigningKeyProvider(jwtKey, jwtIssuer, jwtAudience));

builder.Services.AddAuthentication(options =>
{
    options.DefaultAuthenticateScheme = Microsoft.AspNetCore.Authentication.JwtBearer.JwtBearerDefaults.AuthenticationScheme;
    options.DefaultChallengeScheme = Microsoft.AspNetCore.Authentication.JwtBearer.JwtBearerDefaults.AuthenticationScheme;
})
.AddJwtBearer(options =>
{
    options.TokenValidationParameters = new Microsoft.IdentityModel.Tokens.TokenValidationParameters
    {
        ValidateIssuer = true,
        ValidIssuer = jwtIssuer,
        ValidateAudience = true,
        ValidAudience = jwtAudience,
        ValidateLifetime = true,
        ValidateIssuerSigningKey = true,
        IssuerSigningKey = new Microsoft.IdentityModel.Tokens.SymmetricSecurityKey(System.Text.Encoding.UTF8.GetBytes(jwtKey)),
        RoleClaimType = System.Security.Claims.ClaimTypes.Role,
        ClockSkew = TimeSpan.FromMinutes(1) // Standard drift allowance
    };

    options.Events = new Microsoft.AspNetCore.Authentication.JwtBearer.JwtBearerEvents
    {
        // Tokens live 7 days with no revocation list. Reject if the user has been deactivated
        // (denied/removed vendor), or if the token was issued before their last password reset,
        // so a valid-but-stale token can't keep acting. Both facts come from ONE cached lookup
        // per user (60s) — otherwise every authenticated request costs a DB round-trip, which
        // roughly doubles query volume under load. 60s of revocation lag is acceptable against
        // a 7-day token lifetime, and both writers evict the entry immediately.
        OnTokenValidated = async context =>
        {
            var idClaim = context.Principal?.FindFirst("id")?.Value;
            if (Guid.TryParse(idClaim, out var uid))
            {
                var cache = context.HttpContext.RequestServices
                    .GetRequiredService<Microsoft.Extensions.Caching.Memory.IMemoryCache>();
                var snapshot = await cache.GetOrCreateAsync($"user-active:{uid}", async entry =>
                {
                    entry.AbsoluteExpirationRelativeToNow = TimeSpan.FromSeconds(60);
                    entry.Size = 1;
                    var db = context.HttpContext.RequestServices
                        .GetRequiredService<EliteApp.API.Data.AppDbContext>();
                    return await db.Users
                        .Where(u => u.Id == uid)
                        .Select(u => new EliteApp.API.Services.UserAuthSnapshot(u.IsActive, u.PasswordChangedAt))
                        .FirstOrDefaultAsync();
                });
                if (snapshot is not { IsActive: true })
                {
                    context.Fail("User is inactive.");
                }
                else if (snapshot.PasswordChangedAt is { } passwordChangedAt)
                {
                    var issuedAt = ResolveTokenIssuedAt(context);
                    if (issuedAt is null || issuedAt < passwordChangedAt)
                        context.Fail("Token was issued before the password was changed.");
                }
            }
            else
            {
                context.Fail("Missing user id claim.");
            }
        },
        OnAuthenticationFailed = context =>
        {
            var logger = context.HttpContext.RequestServices
                .GetRequiredService<ILoggerFactory>()
                .CreateLogger("Microsoft.AspNetCore.Authentication.JwtBearer");
            var env = context.HttpContext.RequestServices.GetRequiredService<IHostEnvironment>();
            if (env.IsDevelopment())
                logger.LogDebug(context.Exception, "JWT authentication failed");
            else
                logger.LogWarning("JWT authentication failed");
            return Task.CompletedTask;
        }
    };
});

if (builder.Environment.IsDevelopment())
    Microsoft.IdentityModel.Logging.IdentityModelEventSource.ShowPII = true;

builder.Services.AddCors(options =>
{
    options.AddPolicy("DevCors", policy =>
        policy.AllowAnyOrigin().AllowAnyMethod().AllowAnyHeader());

    options.AddPolicy("ProdCors", policy =>
    {
        var originsText = builder.Configuration["Cors:AllowedOrigins"] ?? string.Empty;
        var origins = originsText.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (origins.Length == 0)
            throw new InvalidOperationException(
                "Cors:AllowedOrigins must list allowed web origins (semicolon-separated), e.g. https://app.example.com");
        policy.WithOrigins(origins)
              .WithMethods("GET", "POST", "PUT", "DELETE", "OPTIONS")
              .WithHeaders("Authorization", "Content-Type", "X-Correlation-ID");
    });
});

var app = builder.Build();

if (!app.Environment.IsDevelopment())
    app.UseForwardedHeaders();

// Global Exception Handler
app.Use(async (context, next) =>
{
    try { await next(); }
    catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
    {
        // Client disconnected — not an application error.
        if (!context.Response.HasStarted)
            context.Response.StatusCode = 499;
    }
    catch (Exception ex)
    {
        var traceId = Activity.Current?.Id ?? context.TraceIdentifier;
        Log.Error(ex, "Unhandled Exception [TraceId: {TraceId}]", traceId);

        // Guard: if the response has already started (e.g., mid-stream file download),
        // writing more bytes would corrupt the output. Let the pipeline handle teardown.
        if (!context.Response.HasStarted)
        {
            context.Response.StatusCode = 500;
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsJsonAsync(new
            {
                message = "An internal server error occurred. Please contact support with this Trace ID.",
                traceId
            });
        }
    }
});

if (app.Environment.IsProduction() &&
    string.IsNullOrWhiteSpace(app.Configuration["Email:Smtp:Host"]))
{
    app.Logger.LogWarning(
        "Production: Email:Smtp:Host is not configured. Password reset will return 503 until SMTP is set.");
}

// Correlation ID middleware — stamps every request with a unique ID for cross-service tracing.
app.Use(async (context, next) =>
{
    var raw = context.Request.Headers["X-Correlation-ID"].FirstOrDefault();
    var correlationId = !string.IsNullOrWhiteSpace(raw)
        && raw.Length <= 64
        && raw.All(c => char.IsAsciiLetterOrDigit(c) || c == '-' || c == '_')
        ? raw
        : Guid.NewGuid().ToString();
    context.Items["CorrelationId"] = correlationId;
    context.Response.Headers["X-Correlation-ID"] = correlationId;
    using (Serilog.Context.LogContext.PushProperty("CorrelationId", correlationId))
    {
        await next();
    }
});

// Configure the HTTP request pipeline.
// HTTPS redirect must be first so no subsequent middleware ever sees a plain-HTTP request.
if (!app.Environment.IsDevelopment())
    app.UseHttpsRedirection();

// wwwroot static content (privacy.html etc.). Uploads are NOT served from disk anymore —
// the /uploads/{fileName} endpoint below streams from IFileStorage (blob in prod).
app.UseStaticFiles();
app.UseResponseCompression();

// Only Development gets the wide-open DevCors. Staging/Production (and any other env) must use
// the origin-locked ProdCors so a non-dev deploy can never accept requests from any origin.
if (app.Environment.IsDevelopment())
    app.UseCors("DevCors");
else
    app.UseCors("ProdCors");

app.Use(async (context, next) =>
{
    context.Response.Headers.Append("X-Content-Type-Options", "nosniff");
    context.Response.Headers.Append("X-Frame-Options", "DENY");
    context.Response.Headers.Append("X-XSS-Protection", "1; mode=block"); // Extra safety
    context.Response.Headers.Append("Referrer-Policy", "no-referrer");
    context.Response.Headers.Append("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none';"); // Hardened CSP (allows inline styles on Legal/Payment/Invite HTML pages)
    
    if (app.Environment.IsProduction())
        context.Response.Headers.Append("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
        
    await next();
});

app.UseAuthentication();
app.UseAuthorization();

// Must run AFTER authentication: the per-user policies partition on the "id" claim, and
// HttpContext.User is empty until authentication has run. Placed earlier, every "per user"
// limit silently degrades to per-IP — which breaks behind carrier NAT, where thousands of
// real users share one address and would exhaust each other's quota.
app.UseRateLimiter();

using (var scope = app.Services.CreateScope())
{
    var services = scope.ServiceProvider;
    var context = services.GetRequiredService<EliteApp.API.Data.AppDbContext>();
    var env = services.GetRequiredService<IHostEnvironment>();
    var configuration = services.GetRequiredService<IConfiguration>();

    // Default: migrate on startup (single-instance App Service / local). For multiple replicas
    // without extra infrastructure, set Database__RunMigrations=false and apply migrations
    // once from CI or `dotnet ef database update` before rolling out new instances.
    var runMigrations = configuration.GetValue("Database:RunMigrations", true);
    if (runMigrations)
        await context.Database.MigrateAsync();
    else
        Log.Warning(
            "Database:RunMigrations is false; skipping EF migrations at startup. Apply pending migrations before serving traffic.");

    // The ix_users_role_approved_active / ix_users_email_lower indexes and the job_number_seq
    // sequence now live in the JobNumberSequenceAndUserIndexes migration, so environments that
    // run migrations from CI (Database__RunMigrations=false here) still get them.
    // Expired password-reset tokens are purged by TokenPurgeService on a daily timer instead of
    // a boot-time delete, so scale-out instance starts do no redundant DB writes.

    const string adminEmail = "admin@elite.com";
    // Use async query — synchronous DB calls block thread-pool threads at startup.
    var existingAdmin = await context.Users.FirstOrDefaultAsync(u => u.Email == adminEmail);

    // Dev-only: a fixed weak password in any internet-reachable environment (incl. Staging)
    // is an instant admin compromise. Non-dev environments use Bootstrap:AdminPassword below.
    if (env.IsDevelopment())
    {
        if (existingAdmin == null)
        {
            var adminUser = new EliteApp.API.Models.User
            {
                Id = Guid.NewGuid(),
                Email = adminEmail,
                PasswordHash = BCrypt.Net.BCrypt.HashPassword("admin123", 12),
                Role = EliteApp.API.Models.UserRole.Admin.ToString(),
                Name = "Elite Admin",
                IsApproved = true,
                CreatedAt = DateTime.UtcNow
            };
            context.Users.Add(adminUser);
            await context.SaveChangesAsync();
        }
        else if (!existingAdmin.PasswordHash.StartsWith("$2"))
        {
            existingAdmin.PasswordHash = BCrypt.Net.BCrypt.HashPassword("admin123", 12);
            await context.SaveChangesAsync();
        }
    }
    else
    {
        var bootstrapPassword = configuration["Bootstrap:AdminPassword"];
        if (existingAdmin == null && !string.IsNullOrWhiteSpace(bootstrapPassword))
        {
            var adminUser = new EliteApp.API.Models.User
            {
                Id = Guid.NewGuid(),
                Email = adminEmail,
                PasswordHash = BCrypt.Net.BCrypt.HashPassword(bootstrapPassword, 12),
                Role = EliteApp.API.Models.UserRole.Admin.ToString(),
                Name = "Elite Admin",
                IsApproved = true,
                CreatedAt = DateTime.UtcNow
            };
            context.Users.Add(adminUser);
            await context.SaveChangesAsync();
        }
    }
}

app.MapHealthChecks("/health", new Microsoft.AspNetCore.Diagnostics.HealthChecks.HealthCheckOptions
{
    AllowCachingResponses = false,
    ResponseWriter = async (context, report) =>
    {
        context.Response.ContentType = "application/json";
        var result = System.Text.Json.JsonSerializer.Serialize(new
        {
            status = report.Status.ToString(),
            checks = report.Entries.Select(e => new { name = e.Key, status = e.Value.Status.ToString() }),
            duration = report.TotalDuration
        });
        await context.Response.WriteAsync(result);
    }
});

app.MapControllers();

// Serve uploads from IFileStorage, preserving the historical /uploads/{name} URL shape that
// is stored in the DB and linked from invoice emails. Anonymous by design (invoice emails go
// to customers who may not be signed in); names are unguessable GUIDs. Strict name check
// blocks path traversal; attachment + nosniff stop same-origin active-content execution.
app.MapGet("/uploads/{fileName}", async (
    string fileName,
    EliteApp.API.Services.Storage.IFileStorage storage,
    HttpResponse response,
    CancellationToken ct) =>
{
    if (!System.Text.RegularExpressions.Regex.IsMatch(
            fileName, @"^[0-9a-fA-F-]{36}\.(jpg|jpeg|png|webp|heic|heif|pdf)$"))
        return Results.NotFound();

    var entry = await storage.OpenReadAsync(fileName, ct);
    if (entry == null)
        return Results.NotFound();

    response.Headers["Content-Disposition"] = "attachment";
    response.Headers["X-Content-Type-Options"] = "nosniff";
    response.Headers["Cache-Control"] = "private, max-age=86400"; // immutable GUID content
    return Results.Stream(entry.Content, entry.ContentType);
}).AllowAnonymous();

// Graceful shutdown: honour SIGTERM from Azure App Service / Kubernetes.
// The host's built-in cancellation token handles in-flight requests; this
// just ensures we log cleanly when the process receives a stop signal.
var lifetime = app.Services.GetRequiredService<IHostApplicationLifetime>();
lifetime.ApplicationStopping.Register(() =>
    Log.Information("Application is shutting down gracefully..."));
lifetime.ApplicationStopped.Register(() =>
    Log.Information("Application has stopped."));

await app.RunAsync();
