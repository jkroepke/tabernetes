package engine

import (
	"reflect"
	"text/template"
	"time"

	"github.com/Masterminds/semver/v3"

	"helm.sh/helm/v4/pkg/chart/common"
)

// The methods that a template of a chart may call. text/template finds methods
// by name with reflect, and the linker then keeps every exported method of the
// whole binary, so patch.go takes that out and asks template.Method instead.
func init() {
	template.Method = method
}

func method(v reflect.Value, name string) any {
	if !v.CanInterface() {
		return nil
	}
	switch x := v.Interface().(type) {
	case files:
		return filesMethod(x, name)
	case *files:
		return filesMethod(*x, name)
	case common.VersionSet:
		return versionSetMethod(x, name)
	case *common.VersionSet:
		return versionSetMethod(*x, name)
	case common.KubeVersion:
		return kubeVersionMethod(&x, name)
	case *common.KubeVersion:
		return kubeVersionMethod(x, name)
	case common.Values:
		return valuesMethod(x, name)
	case *common.Values:
		return valuesMethod(*x, name)
	case semver.Version:
		return semverMethod(&x, name)
	case *semver.Version:
		return semverMethod(x, name)
	case time.Time:
		return timeMethod(x, name)
	case *time.Time:
		return timeMethod(*x, name)
	case time.Duration:
		return durationMethod(x, name)
	case time.Month:
		if name == "String" {
			return x.String
		}
	case time.Weekday:
		if name == "String" {
			return x.String
		}
	}
	return nil
}

func filesMethod(f files, name string) any {
	switch name {
	case "AsConfig":
		return f.AsConfig
	case "AsSecrets":
		return f.AsSecrets
	case "Get":
		return f.Get
	case "GetBytes":
		return f.GetBytes
	case "Glob":
		return f.Glob
	case "Lines":
		return f.Lines
	}
	return nil
}

func versionSetMethod(v common.VersionSet, name string) any {
	if name == "Has" {
		return v.Has
	}
	return nil
}

func kubeVersionMethod(v *common.KubeVersion, name string) any {
	switch name {
	case "GitVersion":
		return v.GitVersion
	case "String":
		return v.String
	}
	return nil
}

func valuesMethod(v common.Values, name string) any {
	switch name {
	case "AsMap":
		return v.AsMap
	case "Encode":
		return v.Encode
	case "PathValue":
		return v.PathValue
	case "Table":
		return v.Table
	case "YAML":
		return v.YAML
	}
	return nil
}

func semverMethod(v *semver.Version, name string) any {
	switch name {
	case "Compare":
		return v.Compare
	case "Equal":
		return v.Equal
	case "GreaterThan":
		return v.GreaterThan
	case "GreaterThanEqual":
		return v.GreaterThanEqual
	case "IncMajor":
		return v.IncMajor
	case "IncMinor":
		return v.IncMinor
	case "IncPatch":
		return v.IncPatch
	case "LessThan":
		return v.LessThan
	case "LessThanEqual":
		return v.LessThanEqual
	case "Major":
		return v.Major
	case "Metadata":
		return v.Metadata
	case "Minor":
		return v.Minor
	case "Original":
		return v.Original
	case "Patch":
		return v.Patch
	case "Prerelease":
		return v.Prerelease
	case "SetMetadata":
		return v.SetMetadata
	case "SetPrerelease":
		return v.SetPrerelease
	case "String":
		return v.String
	}
	return nil
}

func timeMethod(t time.Time, name string) any {
	switch name {
	case "Add":
		return t.Add
	case "AddDate":
		return t.AddDate
	case "After":
		return t.After
	case "Before":
		return t.Before
	case "Day":
		return t.Day
	case "Equal":
		return t.Equal
	case "Format":
		return t.Format
	case "Hour":
		return t.Hour
	case "IsZero":
		return t.IsZero
	case "Local":
		return t.Local
	case "Minute":
		return t.Minute
	case "Month":
		return t.Month
	case "Nanosecond":
		return t.Nanosecond
	case "Round":
		return t.Round
	case "Second":
		return t.Second
	case "String":
		return t.String
	case "Sub":
		return t.Sub
	case "Truncate":
		return t.Truncate
	case "UTC":
		return t.UTC
	case "Unix":
		return t.Unix
	case "UnixMicro":
		return t.UnixMicro
	case "UnixMilli":
		return t.UnixMilli
	case "UnixNano":
		return t.UnixNano
	case "Weekday":
		return t.Weekday
	case "Year":
		return t.Year
	case "YearDay":
		return t.YearDay
	}
	return nil
}

func durationMethod(d time.Duration, name string) any {
	switch name {
	case "Hours":
		return d.Hours
	case "Microseconds":
		return d.Microseconds
	case "Milliseconds":
		return d.Milliseconds
	case "Minutes":
		return d.Minutes
	case "Nanoseconds":
		return d.Nanoseconds
	case "Round":
		return d.Round
	case "Seconds":
		return d.Seconds
	case "String":
		return d.String
	case "Truncate":
		return d.Truncate
	}
	return nil
}
