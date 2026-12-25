namespace FieldTask.Api.Idempotency;

// Write-only stream that passes everything straight through to the real response stream and keeps a
// copy of up to maxBytes, so the filter can store the exact bytes the client received.
// If the response is bigger than the cap it stops copying and reports Overflowed (such a response
// is not stored, see IdempotencyFilter).
internal sealed class CappedCopyStream(Stream inner, int maxBytes) : Stream
{
    private readonly MemoryStream _copy = new();

    public bool Overflowed { get; private set; }

    public int CopiedLength => (int)_copy.Length;

    public ReadOnlyMemory<byte> CopiedBytes => _copy.GetBuffer().AsMemory(0, CopiedLength);

    public override bool CanRead => false;
    public override bool CanSeek => false;
    public override bool CanWrite => true;
    public override long Length => throw new NotSupportedException();
    public override long Position
    {
        get => throw new NotSupportedException();
        set => throw new NotSupportedException();
    }

    public override void Write(byte[] buffer, int offset, int count) => Write(buffer.AsSpan(offset, count));

    public override void Write(ReadOnlySpan<byte> buffer)
    {
        inner.Write(buffer);
        Capture(buffer);
    }

    public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
        WriteAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

    public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
    {
        await inner.WriteAsync(buffer, cancellationToken);
        Capture(buffer.Span);
    }

    public override void Flush() => inner.Flush();

    public override Task FlushAsync(CancellationToken cancellationToken) => inner.FlushAsync(cancellationToken);

    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();

    private void Capture(ReadOnlySpan<byte> buffer)
    {
        if (Overflowed)
            return;

        if (_copy.Length + buffer.Length > maxBytes)
        {
            Overflowed = true;
            _copy.SetLength(0); // not needed any more; free the memory early
            return;
        }

        _copy.Write(buffer);
    }

    // Disposing the wrapper must not close the real response stream.
    protected override void Dispose(bool disposing)
    {
        if (disposing)
            _copy.Dispose();
        base.Dispose(disposing);
    }
}
