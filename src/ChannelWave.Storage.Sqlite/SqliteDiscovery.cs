using ChannelWave.Core;
using Microsoft.EntityFrameworkCore;
using System.Text.Json;

namespace ChannelWave.Storage.Sqlite;

public sealed partial class SqliteLibrary
{
    private sealed record OverviewLabels(int TrackCount, string Performer, string? OriginalPerformer,
        string? PerformerOverride, string? EmbeddedArtist, string? Album);

    public Task<LibraryOverview> OverviewAsync(long account, CancellationToken ct = default)
        => Task.Run(async () =>
        {
            using var activity = searchActivity.StartActivity("Read library overview");
            await using var db = Open();
            // Counts need only names and credits. Group exact labels first, then apply the shared normalization rules.
            var labels = await db.Database.SqlQuery<OverviewLabels>($"""
                SELECT COUNT(*) AS TrackCount, json_extract(Json, '$.Performer') AS Performer,
                    json_extract(Json, '$.OriginalPerformer') AS OriginalPerformer,
                    json_extract(Json, '$.PerformerOverride') AS PerformerOverride,
                    json_extract(Json, '$.EmbeddedMetadata.Artist') AS EmbeddedArtist,
                    json_extract(Json, '$.EmbeddedMetadata.Album') AS Album
                FROM Tracks WHERE Account = {account} GROUP BY 2, 3, 4, 5, 6
                """).ToArrayAsync(ct);
            var artists = new HashSet<string>(StringComparer.Ordinal);
            var albums = new HashSet<string>(StringComparer.Ordinal);
            var total = 0;
            foreach (var label in labels)
            {
                ct.ThrowIfCancellationRequested();
                total += label.TrackCount;
                var artist = LibraryDiscovery.ArtistKey(label.Performer, label.OriginalPerformer, label.PerformerOverride, label.EmbeddedArtist);
                if (artist is not null) artists.Add(artist);
                if (LibraryDiscovery.AlbumKey(artist, label.Album) is { } album) albums.Add(album);
            }
            return new LibraryOverview(total, artists.Count, albums.Count);
        }, ct);
    public Task<RecentTrack[]> RecentTracksPageAsync(long account, int offset, int limit, CancellationToken ct = default)
        => Task.Run(() => ReadRecentAsync(account, offset, limit, ct), ct);
    public Task<RecentTrack[]> RecentTracksAsync(long account, int limit = 6, CancellationToken ct = default)
        => RecentTracksPageAsync(account, 0, Math.Clamp(limit, 1, 100), ct);

    private sealed record RecentListen(string Track, long LastActive, string Json);

    private async Task<RecentTrack[]> ReadRecentAsync(long account, int offset, int limit, CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(offset);
        await using var db = Open();
        var rows = await db.Database.SqlQuery<RecentListen>($"""
            WITH recent AS (
                SELECT Track, MAX(LastActive) AS LastActive FROM Listens
                WHERE Account = {account} AND json_extract(Json, '$.activeMilliseconds') > 0
                GROUP BY Track ORDER BY LastActive DESC, Track LIMIT {Math.Clamp(limit, 1, 1000)} OFFSET {offset}
            )
            SELECT recent.Track, recent.LastActive, (
                SELECT Json FROM Listens
                WHERE Account = {account} AND Track = recent.Track AND LastActive = recent.LastActive
                ORDER BY Id DESC LIMIT 1
            ) AS Json FROM recent ORDER BY recent.LastActive DESC, recent.Track
            """).ToArrayAsync(ct);
        ct.ThrowIfCancellationRequested();
        return rows.Select(row => new RecentTrack(Guid.Parse(row.Track), row.LastActive,
            JsonSerializer.Deserialize<ListeningEvent>(row.Json, ListeningJson)?.Track)).ToArray();
    }
}
