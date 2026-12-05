using ChannelWave.Core;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using System.Text.Json;

namespace ChannelWave.Storage.Sqlite;

[DbContext(typeof(LibraryDb))]
[Migration("202611060004_NewestTrackOrder")]
public sealed class NewestTrackOrder : Migration
{
    internal const string Liked = "CASE WHEN json_valid(Json) THEN json_extract(Json, '$.Favorite') END = 1";

    protected override void Up(MigrationBuilder migration)
    {
        const string added = "replace(json_extract(Json, '$.AddedAt'), 'Z', '+00:00')";
        // Index UTC ticks without rounding the serialized fractions to milliseconds.
        migration.Sql($"""
            ALTER TABLE Tracks ADD COLUMN AddedTicks INTEGER GENERATED ALWAYS AS (CASE WHEN json_valid(Json) THEN
                unixepoch(substr({added}, 1, 19) || substr({added}, -6)) * 10000000
                + CAST(substr(substr({added}, 20, length({added}) - 25) || '0000000', 2, 7) AS INTEGER)
            END) VIRTUAL;
            CREATE INDEX IX_Tracks_Account_Newest ON Tracks(Account, AddedTicks DESC, Identity);
            CREATE INDEX IX_Tracks_Account_LikedNewest ON Tracks(Account, AddedTicks DESC, Identity) WHERE {Liked};
            """);
    }

    protected override void Down(MigrationBuilder migration) => migration.Sql("""
        DROP INDEX IX_Tracks_Account_LikedNewest;
        DROP INDEX IX_Tracks_Account_Newest;
        ALTER TABLE Tracks DROP COLUMN AddedTicks;
        """);
}

public sealed partial class SqliteLibrary
{
    private async Task<IReadOnlyList<Track>> ReadNewestPageAsync(LibraryDb db, long account, LibrarySearchRequest request, CancellationToken ct)
    {
        var saved = await db.Documents.AsNoTracking().Where(row => row.Account == account && row.Key == AddedBaselineDocumentKey)
            .Select(row => row.Json).SingleOrDefaultAsync(ct);
        DateTimeOffset baseline;
        if (saved is not null) baseline = JsonSerializer.Deserialize<DateTimeOffset>(saved);
        else
        {
            await writes.WaitAsync(ct);
            try
            {
                baseline = await EnsureAddedBaselineAsync(db, account, ct);
                await db.SaveChangesAsync(ct);
            }
            finally { writes.Release(); }
        }

        var ticks = baseline.UtcTicks - DateTimeOffset.UnixEpoch.UtcTicks;
        var scope = request.Favorites || request.Criteria.LikedOnly
            ? $"Account = {{0}} AND {NewestTrackOrder.Liked}" : "Account = {0}";
        var offset = request.Offset;
        var tracks = new List<Track>();

        await db.Database.OpenConnectionAsync(ct);
        await using var transaction = ((SqliteConnection)db.Database.GetDbConnection()).BeginTransaction(deferred: true);
        await db.Database.UseTransactionAsync(transaction, ct);

        // Missing dates sort at the account's baseline. Merge the two identity-ordered
        // ranges at that instant so even a library of legacy rows can page by index.
        const string pageBounds = "LIMIT {2} OFFSET {3}";
        const string newestOrder = "ORDER BY AddedTicks DESC, Identity";
        var newer = $"FROM Tracks WHERE {scope} AND AddedTicks > {{1}}";
        var atBaseline = $$"""
            SELECT Identity FROM Tracks WHERE {{scope}} AND AddedTicks = {1}
            UNION ALL
            SELECT Identity FROM Tracks WHERE {{scope}} AND AddedTicks IS NULL
            """;
        var older = $"FROM Tracks WHERE {scope} AND AddedTicks < {{1}}";

        await AppendPageAsync($"SELECT Json AS Value {newer} {newestOrder} {pageBounds}", $"SELECT 1 {newer}");
        if (tracks.Count < request.Limit)
        {
            // Apply offset to the merged index keys before fetching the page's JSON.
            var baselinePage = $$"""
                SELECT (SELECT Json FROM Tracks WHERE Account = {0} AND Identity = selected.Identity) AS Value
                FROM ({{atBaseline}} ORDER BY Identity {{pageBounds}}) AS selected
                ORDER BY selected.Identity
                """;
            await AppendPageAsync(baselinePage, atBaseline);
        }
        if (tracks.Count < request.Limit)
            await AppendPageAsync($"SELECT Json AS Value {older} {newestOrder} {pageBounds}");
        ct.ThrowIfCancellationRequested();
        return tracks;

        async Task AppendPageAsync(string pageSql, string? countRange = null)
        {
            // Only constant SQL fragments form the query. EF binds all values.
            var page = await db.Database.SqlQueryRaw<string>(pageSql, account, ticks, request.Limit - tracks.Count, offset).ToArrayAsync(ct);
            tracks.AddRange(page.Select(json => JsonSerializer.Deserialize<Track>(json)!));
            if (offset == 0 || tracks.Count == request.Limit || countRange is null) return;
            if (page.Length > 0) offset = 0;
            else
            {
                // This entire range preceded the requested page. Count only the skipped keys.
                var countSql = "SELECT COUNT(*) AS Value FROM (" + countRange + " LIMIT {2})";
                var skipped = await db.Database.SqlQueryRaw<int>(countSql, account, ticks, offset).ToArrayAsync(ct);
                offset -= skipped[0];
            }
        }
    }
}
