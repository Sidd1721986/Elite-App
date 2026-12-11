namespace EliteApp.API.Services.Storage;

/// <summary>
/// Path-based storage. In production this points at the App Service /home share
/// (persistent, shared across instances); in dev it points at wwwroot/uploads.
/// A plain container path would be ephemeral — the root must be durable in prod.
/// </summary>
public sealed class LocalFileStorage : IFileStorage
{
    private readonly string _root;

    private static readonly Dictionary<string, string> ExtensionContentTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        [".jpg"] = "image/jpeg", [".jpeg"] = "image/jpeg", [".png"] = "image/png",
        [".webp"] = "image/webp", [".heic"] = "image/heic", [".heif"] = "image/heif",
        [".pdf"] = "application/pdf",
    };

    public LocalFileStorage(string rootPath)
    {
        _root = Path.GetFullPath(rootPath);
        Directory.CreateDirectory(_root);
    }

    private string ResolveSafePath(string fileName)
    {
        var fullPath = Path.GetFullPath(Path.Combine(_root, fileName));
        var rootWithSep = _root.EndsWith(Path.DirectorySeparatorChar)
            ? _root
            : _root + Path.DirectorySeparatorChar;
        if (!fullPath.StartsWith(rootWithSep, StringComparison.Ordinal))
            throw new ArgumentException("Invalid file path.", nameof(fileName));
        return fullPath;
    }

    public async Task SaveAsync(string fileName, Stream content, string contentType, CancellationToken ct = default)
    {
        var path = ResolveSafePath(fileName);
        await using var stream = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.None, bufferSize: 81920, useAsync: true);
        await content.CopyToAsync(stream, ct);
    }

    public Task<FileStorageEntry?> OpenReadAsync(string fileName, CancellationToken ct = default)
    {
        var path = ResolveSafePath(fileName);
        if (!System.IO.File.Exists(path))
            return Task.FromResult<FileStorageEntry?>(null);

        var contentType = ExtensionContentTypes.GetValueOrDefault(
            Path.GetExtension(fileName), "application/octet-stream");
        var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, bufferSize: 81920, useAsync: true);
        return Task.FromResult<FileStorageEntry?>(new FileStorageEntry(stream, contentType, stream.Length));
    }
}
