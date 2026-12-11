using Microsoft.AspNetCore.Mvc;

namespace EliteApp.API.Controllers
{
    [ApiController]
    [Route("app")]
    public class AppController : ControllerBase
    {
        private readonly ILogger<AppController> _logger;

        public AppController(ILogger<AppController> logger)
        {
            _logger = logger;
        }

        [HttpGet]
        public IActionResult Download()
        {
            string rawUserAgent = Request.Headers["User-Agent"].ToString();
            string userAgent = rawUserAgent.ToLowerInvariant();
            
            // Store URLs use the live App Store Connect app id and the Android bundle id.
            string iOSStoreUrl     = "https://apps.apple.com/app/id6779766867";
            string androidStoreUrl = "https://play.google.com/store/apps/details?id=com.elitehomeservicesusa.app";
            string fallbackUrl     = "https://elitehomeservicesusa.com";

            if (userAgent.Contains("iphone") || userAgent.Contains("ipad") || userAgent.Contains("ipod"))
            {
                _logger.LogInformation("Redirecting iOS user to: {Url}", iOSStoreUrl);
                return Redirect(iOSStoreUrl);
            }

            if (userAgent.Contains("android"))
            {
                _logger.LogInformation("Redirecting Android user to: {Url}", androidStoreUrl);
                return Redirect(androidStoreUrl);
            }

            var safeUa = rawUserAgent.Length > 200 ? rawUserAgent[..200] : rawUserAgent;
            safeUa = safeUa.Replace('\r', ' ').Replace('\n', ' ');
            _logger.LogWarning("Unknown device (User-Agent: {UserAgent}). Redirecting to fallback.", safeUa);
            return Redirect(fallbackUrl);
        }
    }
}
