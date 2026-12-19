/// App releases and minimum builds are compared within one platform only.
/// A newer marketing version is valid even when its build number is lower.
class PlayerVersion implements Comparable<PlayerVersion> {
  const PlayerVersion._(this.version, this.build);

  final String version;
  final int? build;
  static final _version = RegExp(
    r'^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}$',
  );

  static PlayerVersion? installed(String release) {
    final parts = release.split('+');
    if (parts.length != 2 ||
        !RegExp(r'^[1-9][0-9]{0,9}$').hasMatch(parts.last)) {
      return null;
    }
    return _parse(parts.first, int.parse(parts.last));
  }

  static PlayerVersion? _parse(Object? version, Object? build) {
    if (version is! String || !_version.hasMatch(version)) return null;
    if (build != null && (build is! int || build <= 0 || build > 2147483647)) {
      return null;
    }
    return PlayerVersion._(version, build as int?);
  }

  @override
  int compareTo(PlayerVersion other) {
    final left = version.split('.');
    final right = other.version.split('.');
    for (var i = 0; i < left.length; i++) {
      final diff = int.parse(left[i]).compareTo(int.parse(right[i]));
      if (diff != 0) return diff;
    }
    return (build ?? 0).compareTo(other.build ?? 0);
  }
}

class PlayerUpdatePolicy {
  const PlayerUpdatePolicy._(this.revision, this.target, this.mandatory);

  final int revision;
  final PlayerVersion? target;
  final bool mandatory;

  static PlayerUpdatePolicy? parse(Object? value, String platform) {
    if (value is! Map || value['platform'] != platform) return null;
    final revision = value['revision'];
    if (revision is! int || revision < 1 || revision > 2147483647) return null;
    final mode = value['mode'];
    if (mode == 'normal') return PlayerUpdatePolicy._(revision, null, false);
    if (mode != 'recommended' && mode != 'mandatory') return null;
    final target = PlayerVersion._parse(
      value['target_version'],
      value['target_build'],
    );
    if (target == null) return null;
    return PlayerUpdatePolicy._(revision, target, mode == 'mandatory');
  }

  bool appliesTo(PlayerVersion installed) =>
      target != null && installed.compareTo(target!) < 0;
}
