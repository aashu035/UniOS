import React, { useEffect, useMemo, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Icon } from '../../components/uni/Icon';
import { ErrorText } from '../../components/uni/form';
import { RoundButton, T, Tap } from '../../components/uni/primitives';
import { Sheet } from '../../components/uni/Sheet';
import { hue, sans, tint, useUni } from '../../components/uni/theme';
import { getLocalDateString } from '../../core/utils/date';
import { useAcademic } from '../../domains/academic/hooks';
import { clock, minutesOf, verdict, WEEKDAY_SHORT } from '../../domains/academic/logic';
import { clashSummary, DURATION, findClashes, type Part, type TakenSlot } from '../../domains/academic/setup';
import { weeklySlots } from '../../domains/academic/weekSlots';
import { CourseOverviewService, type CourseOverview } from '../../domains/workspace/CourseOverviewService';
import { WorkspaceRepository, type ScheduleComponentInput } from '../../domains/workspace/repository';
import { checkCourseCode, checkCourseName } from '../../core/utils/validate';

const CREDITS = [1, 2, 3, 4, 5, 6];
const TARGETS = [60, 65, 70, 75, 80, 85];
const ALL_PARTS: Part[] = ['theory', 'lab', 'tutorial'];
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0]; // Mon–Sat, Sun
const DURATION_PRESETS = [
  { label: '50m', mins: 50 },
  { label: '1h', mins: 60 },
  { label: '1h 30m', mins: 90 },
  { label: '2h', mins: 120 },
];
const TYPE_LABEL: Record<Part, string> = { theory: 'Theory', lab: 'Lab', tutorial: 'Tutorial' };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

type SlotDraft = {
  key: string;
  id?: number;
  part: Part;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
};

type Draft = {
  name: string;
  code: string;
  credits: number | null;
  target: number;
  faculty: string;
  room: string;
  notes: string;
  parts: Part[];
  slots: SlotDraft[];
};

const pad2 = (n: number) => String(n).padStart(2, '0');
const fromMinutes = (total: number) => {
  const clamped = Math.max(0, Math.min(23 * 60 + 55, total));
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
};
const stepTime = (hhmm: string, delta: number) => {
  const base = HHMM.test(hhmm) ? minutesOf(hhmm) : 9 * 60;
  return fromMinutes(Math.round((base + delta) / 5) * 5);
};
const sortSlots = (list: SlotDraft[]) =>
  list.slice().sort((a, b) => {
    const da = a.dayOfWeek === 0 ? 7 : a.dayOfWeek;
    const db = b.dayOfWeek === 0 ? 7 : b.dayOfWeek;
    return da - db || a.startTime.localeCompare(b.startTime) || a.part.localeCompare(b.part);
  });

/** Edit course: course details, parts & weekly slots with clash checks, target, faculty/room. */
export default function EditCourse() {
  const p = useUni();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const courseId = Number(id);
  const { data } = useAcademic();
  const [detail, setDetail] = useState<CourseOverview | null | undefined>(undefined);
  const [orig, setOrig] = useState<Draft | null>(null);
  const [d, setD] = useState<Draft | null>(null);
  const [taken, setTaken] = useState<TakenSlot[]>([]);
  const [saving, setSaving] = useState(false);
  const [delArmed, setDelArmed] = useState(false);
  const [editor, setEditor] = useState<{ mode: 'add' | 'edit'; slot: SlotDraft } | null>(null);

  useEffect(() => {
    CourseOverviewService.getCourseDetail(courseId).then((x) => {
      setDetail(x);
      if (!x) return;
      const main = x.components.find((c) => c.type === 'theory') ?? x.components[0];
      const existingParts = ALL_PARTS.filter((pt) => pt === 'theory' || x.components.some((c) => c.type === pt));
      const existingSlots = sortSlots(
        x.components.flatMap((c) =>
          c.schedules.map((s) => ({
            key: `existing-${s.id}`,
            id: s.id,
            part: c.type,
            dayOfWeek: s.dayOfWeek,
            startTime: s.startTime,
            endTime: s.endTime,
          })),
        ),
      );
      const draft: Draft = {
        name: x.course.name,
        code: x.course.code ?? '',
        credits: x.course.credits ?? null,
        target: x.course.targetAttendance ?? 75,
        faculty: main?.activeFaculty?.name ?? '',
        room: main?.activeVenue?.name ?? '',
        notes: x.course.notes ?? '',
        parts: existingParts,
        slots: existingSlots,
      };
      setOrig(draft);
      setD(draft);
    }).catch(() => setDetail(null));
  }, [courseId]);

  useEffect(() => {
    if (!Number.isFinite(courseId)) return;
    weeklySlots(courseId).then(setTaken).catch(() => setTaken([]));
  }, [courseId]);

  const clashes = useMemo(() => {
    if (!d) return [];
    return findClashes(d.slots, taken);
  }, [d?.slots, taken]);

  const header = (right?: React.ReactNode) => (
    <View style={[styles.top, { paddingTop: insets.top + 8 }]}>
      <RoundButton icon="chevron-left" label="Back" onPress={() => router.back()} />
      <T w={800} size={20} style={{ flex: 1, letterSpacing: -0.4 }}>Edit course</T>
      {right}
    </View>
  );
  if (detail === undefined || (detail && !d)) return <View style={{ flex: 1, backgroundColor: p.bg }}>{header()}</View>;
  if (!detail || !d || !orig) {
    return <View style={{ flex: 1, backgroundColor: p.bg }}>{header()}<T c={p.muted} style={{ padding: 20 }}>Course not found.</T></View>;
  }

  const scheduleDirty = JSON.stringify({ parts: d.parts, slots: d.slots }) !== JSON.stringify({ parts: orig.parts, slots: orig.slots });
  const dirty = JSON.stringify(d) !== JSON.stringify(orig);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => (x ? { ...x, [k]: v } : x));
  const course = data?.courseById.get(courseId);
  const v = course ? verdict(course.att.attended, course.att.total, d.target) : null;
  const vText = !course || course.att.pct === null ? 'Mark a few classes to see where you stand.'
    : v!.need > 0 ? `You're at ${course.att.pct}%. ${v!.text} to reach ${d.target}%.`
    : v!.skip > 0 ? `You're at ${course.att.pct}%. You can skip ${v!.skip} and stay above ${d.target}%.`
    : `You're at ${course.att.pct}%, right on the line for ${d.target}%.`;
  const vColor = !v ? p.muted : v.tone === 'danger' ? p.danger : v.tone === 'warn' ? p.warn : p.success;

  const partStyle = (part: Part, active: boolean) => {
    if (!active) return { bg: p.surface, fg: p.muted, border: p.hair };
    if (part === 'theory') return { bg: p.primary, fg: '#fff', border: p.primary };
    if (part === 'lab') return { bg: tint(hue.green, p.dark ? 24 : 20), fg: p.dark ? '#6EE7B7' : '#047857', border: tint(hue.green, 35) };
    return { bg: tint(hue.amber, p.dark ? 24 : 20), fg: p.dark ? '#FCD34D' : '#92400E', border: tint(hue.amber, 35) };
  };

  const badgeStyle = (part: Part) => {
    if (part === 'theory') return { bg: p.primarySoft, fg: p.primary };
    if (part === 'lab') return { bg: tint(hue.green, p.dark ? 24 : 18), fg: p.dark ? '#6EE7B7' : '#047857' };
    return { bg: tint(hue.amber, p.dark ? 24 : 18), fg: p.dark ? '#FCD34D' : '#92400E' };
  };

  const togglePart = (part: Part) => {
    if (part === 'theory') return;
    setD((curr) => {
      if (!curr) return curr;
      const on = curr.parts.includes(part);
      const nextParts = on
        ? curr.parts.filter((x) => x !== part)
        : ALL_PARTS.filter((x) => x === part || curr.parts.includes(x));
      const nextSlots = on ? curr.slots.filter((s) => s.part !== part) : curr.slots;
      return { ...curr, parts: nextParts, slots: nextSlots };
    });
  };

  const openAddSlot = () => {
    const defaultPart: Part = d.parts[0] ?? 'theory';
    const startTime = '09:00';
    const endTime = fromMinutes(minutesOf(startTime) + DURATION[defaultPart]);
    setEditor({
      mode: 'add',
      slot: {
        key: `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        part: defaultPart,
        dayOfWeek: 1,
        startTime,
        endTime,
      },
    });
  };

  const openEditSlot = (slot: SlotDraft) => {
    setEditor({ mode: 'edit', slot: { ...slot } });
  };

  const removeSlot = (key: string) => {
    setD((curr) => (curr ? { ...curr, slots: curr.slots.filter((s) => s.key !== key) } : curr));
  };

  const editorError = editor
    ? !HHMM.test(editor.slot.startTime) || !HHMM.test(editor.slot.endTime)
      ? 'Enter valid HH:MM times.'
      : editor.slot.startTime >= editor.slot.endTime
        ? 'End time must be after start time.'
        : null
    : null;

  const commitSlot = () => {
    if (!editor || editorError) return;
    setD((curr) => {
      if (!curr) return curr;
      const nextSlots = editor.mode === 'add'
        ? [...curr.slots, editor.slot]
        : curr.slots.map((s) => (s.key === editor.slot.key ? editor.slot : s));
      return { ...curr, slots: sortSlots(nextSlots) };
    });
    setEditor(null);
  };

  const performSave = async (name: string, code: string | null) => {
    setSaving(true);
    try {
      await WorkspaceRepository.updateCourseIdentity(courseId, {
        name,
        code: code ?? undefined,
        credits: d.credits!,
        targetAttendance: d.target,
        notes: d.notes,
      });

      if (scheduleDirty) {
        const componentsPayload: ScheduleComponentInput[] = d.parts.map((part) => {
          const partSlots = d.slots.filter((s) => s.part === part);
          const existingComp = detail.components.find((c) => c.type === part);
          const durationMinutes = partSlots.length > 0
            ? minutesOf(partSlots[0].endTime) - minutesOf(partSlots[0].startTime)
            : existingComp?.durationMinutes ?? DURATION[part];
          return {
            type: part,
            durationMinutes,
            sessions: partSlots.map((s) => ({
              id: s.id,
              dayOfWeek: s.dayOfWeek,
              startTime: s.startTime,
              endTime: s.endTime,
            })),
          };
        });
        await WorkspaceRepository.updateCourseSchedule(courseId, componentsPayload);
      }

      // Faculty and room changes apply from today, so older classes keep who taught them and where.
      const facultyChanged = d.faculty.trim() && d.faculty.trim() !== orig.faculty;
      const roomChanged = d.room.trim() && d.room.trim() !== orig.room;
      if (facultyChanged || roomChanged) {
        const today = getLocalDateString(new Date());
        const latest = scheduleDirty ? await CourseOverviewService.getCourseDetail(courseId) : detail;
        for (const comp of latest?.components ?? detail.components) {
          if (facultyChanged) await WorkspaceRepository.changeHistoricalFaculty(comp.id, d.faculty.trim(), today);
          if (roomChanged) await WorkspaceRepository.changeHistoricalVenue(comp.id, d.room.trim(), today);
        }
      }
      router.back();
    } catch (e: any) {
      Alert.alert('Could not save', e?.message ?? 'Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (!dirty || saving) { if (!dirty) router.back(); return; }
    const nc = checkCourseName(d.name);
    if (!nc.ok) { Alert.alert('Course name', nc.error); return; }
    const cc = checkCourseCode(d.code);
    if (!cc.ok) { Alert.alert('Course code', cc.error); return; }
    if (!d.credits) { Alert.alert('Credits', 'Pick how many credits this course has.'); return; }
    for (const s of d.slots) {
      if (!HHMM.test(s.startTime) || !HHMM.test(s.endTime) || s.startTime >= s.endTime) {
        Alert.alert('Invalid slot time', 'Each weekly slot must have an end time after its start time.');
        return;
      }
    }
    if (scheduleDirty && clashes.length > 0) {
      Alert.alert(
        'Two classes at the same time',
        `Clashes: ${clashSummary(clashes)}.\n\nSave anyway only if this really happens, e.g. a backlog, minor or extra class.`,
        [
          { text: 'Go back', style: 'cancel' },
          { text: 'Save anyway', onPress: () => { performSave(nc.value, cc.value); } },
        ],
      );
      return;
    }
    await performSave(nc.value, cc.value);
  };

  const del = async () => {
    if (!delArmed) { setDelArmed(true); return; }
    try {
      await WorkspaceRepository.deleteWorkspace(courseId);
      router.replace('/(main)/today');
    } catch (e: any) {
      Alert.alert('Could not delete', e?.message ?? 'Please try again.');
    }
  };

  const chips = (values: number[], on: number | null, pick: (n: number) => void, label: string) => (
    <View style={styles.chips}>
      {values.map((n) => (
        <Tap key={n} onPress={() => pick(n)} accessibilityRole="radio" accessibilityState={{ selected: on === n }} accessibilityLabel={`${n} ${label}`}
          style={[styles.chip, { backgroundColor: on === n ? p.primary : p.surface }]}>
          <T w={800} size={15} c={on === n ? '#fff' : p.text}>{n}</T>
        </Tap>
      ))}
    </View>
  );
  const field = (label: string, value: string, onChange: (t: string) => void, extra?: object) => (
    <View style={{ gap: 6 }}>
      <T w={700} c={p.muted} size={12}>{label}</T>
      <TextInput value={value} onChangeText={onChange} placeholderTextColor={p.muted} accessibilityLabel={label}
        style={[styles.input, sans(600), { backgroundColor: p.surface, borderColor: p.border, color: p.text }, extra]} />
    </View>
  );
  const section = (title: string) => <T w={800} c={p.muted} size={11.5} style={{ letterSpacing: 0.8, marginTop: 8, marginHorizontal: 4 }}>{title}</T>;
  const card = { backgroundColor: p.elev, borderColor: p.hair };

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: p.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      {header(
        <Tap onPress={save} accessibilityRole="button" style={[styles.save, { backgroundColor: dirty ? p.primary : p.surface }]}>
          <T w={800} size={14} c={dirty ? '#fff' : p.muted}>{saving ? 'Saving…' : 'Save'}</T>
        </Tap>,
      )}
      <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 6, paddingBottom: 48 + insets.bottom, gap: 10 }} keyboardShouldPersistTaps="handled">
        {section('COURSE')}
        <View style={[styles.card, card]}>
          {field('Name', d.name, (t) => set('name', t))}
          {field('Course code', d.code, (t) => set('code', t.toUpperCase()))}
          <View style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <T w={700} c={p.muted} size={12}>Credits</T>
              {!d.credits ? <T w={700} c={p.warn} size={12}>Required</T> : null}
            </View>
            {chips(CREDITS, d.credits, (n) => set('credits', n), 'credits')}
          </View>
        </View>

        {section('PARTS & WEEKLY SLOTS')}
        <View style={[styles.card, card]}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {ALL_PARTS.map((part) => {
              const active = d.parts.includes(part);
              const locked = part === 'theory';
              const st = partStyle(part, active);
              return (
                <Tap
                  key={part}
                  disabled={locked}
                  onPress={() => togglePart(part)}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: active, disabled: locked }}
                  accessibilityLabel={`${TYPE_LABEL[part]}${locked ? ' (required)' : ''}`}
                  style={[styles.partChip, { backgroundColor: st.bg, borderColor: st.border }]}
                >
                  <T w={700} size={13} c={st.fg}>{TYPE_LABEL[part]}</T>
                  {locked ? <Icon name="lock" size={13} color={st.fg} /> : null}
                </Tap>
              );
            })}
          </View>

          {d.slots.length > 0 ? (
            <View>
              {d.slots.map((slot, idx) => {
                const badge = badgeStyle(slot.part);
                return (
                  <View
                    key={slot.key}
                    style={[
                      styles.slotRow,
                      idx < d.slots.length - 1 ? { borderBottomWidth: 1, borderBottomColor: p.hair } : null,
                    ]}
                  >
                    <View style={styles.slotLeft}>
                      <View style={[styles.partBadge, { backgroundColor: badge.bg }]}>
                        <T w={800} size={10} c={badge.fg} style={{ letterSpacing: 0.4 }}>
                          {TYPE_LABEL[slot.part].toUpperCase()}
                        </T>
                      </View>
                      <T w={600} size={13.5} style={{ flex: 1 }} numberOfLines={1}>
                        {`${WEEKDAY_SHORT[slot.dayOfWeek]}  ${clock(slot.startTime)} – ${clock(slot.endTime)}`}
                      </T>
                    </View>
                    <View style={styles.slotActions}>
                      <Tap
                        onPress={() => openEditSlot(slot)}
                        accessibilityRole="button"
                        accessibilityLabel={`Edit ${TYPE_LABEL[slot.part]} slot on ${WEEKDAY_SHORT[slot.dayOfWeek]}`}
                        hitSlop={6}
                        style={styles.iconBtn}
                      >
                        <Icon name="pencil" size={16} color={p.muted} />
                      </Tap>
                      <Tap
                        onPress={() => removeSlot(slot.key)}
                        accessibilityRole="button"
                        accessibilityLabel={`Delete ${TYPE_LABEL[slot.part]} slot on ${WEEKDAY_SHORT[slot.dayOfWeek]}`}
                        hitSlop={6}
                        style={styles.iconBtn}
                      >
                        <Icon name="trash-2" size={16} color={p.muted} />
                      </Tap>
                    </View>
                  </View>
                );
              })}
            </View>
          ) : (
            <T c={p.muted} size={13} style={{ lineHeight: 18 }}>
              No weekly slots yet. Add when this course meets to see it on your timetable.
            </T>
          )}

          {clashes.length > 0 ? (
            <View style={[styles.clashBox, { backgroundColor: tint(p.danger, 10), borderColor: tint(p.danger, 22) }]} accessibilityRole="alert">
              <View style={{ marginTop: 1 }}>
                <Icon name="triangle-alert" size={16} color={p.danger} />
              </View>
              <T w={600} size={12.5} c={p.danger} style={{ flex: 1, lineHeight: 18 }}>
                {`Clash: ${clashSummary(clashes)}`}
              </T>
            </View>
          ) : null}

          <Tap
            onPress={openAddSlot}
            accessibilityRole="button"
            accessibilityLabel="Add slot"
            style={[styles.addSlotBtn, { backgroundColor: p.primarySoft }]}
          >
            <T w={700} size={14} c={p.primary}>+ Add slot</T>
          </Tap>
        </View>

        {section('ATTENDANCE TARGET (%)')}
        <View style={[styles.card, card]}>
          {chips(TARGETS, d.target, (n) => set('target', n), 'percent')}
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <Icon name="target" size={15} color={vColor} />
            <T w={700} size={13} c={vColor} style={{ flex: 1 }}>{vText}</T>
          </View>
          <T c={p.muted} size={12} style={{ lineHeight: 17 }}>DCRUST requires 75% of all classes held in a subject. Pick a higher target if you want a safety margin.</T>
        </View>

        {section('CLASS DETAILS')}
        <View style={[styles.card, card]}>
          {field('Faculty', d.faculty, (t) => set('faculty', t))}
          {field('Room', d.room, (t) => set('room', t))}
          <View style={{ gap: 6 }}>
            <T w={700} c={p.muted} size={12}>Notes</T>
            <TextInput value={d.notes} onChangeText={(t) => set('notes', t)} multiline textAlignVertical="top" placeholder="Anything to remember about this course"
              placeholderTextColor={p.muted} accessibilityLabel="Notes"
              style={[styles.input, sans(500), { height: 84, paddingTop: 10, backgroundColor: p.surface, borderColor: p.border, color: p.text }]} />
          </View>
          <T c={p.muted} size={12} style={{ lineHeight: 17 }}>Faculty and room changes apply from today; older classes keep their details.</T>
        </View>

        <View style={[styles.card, { marginTop: 10, backgroundColor: tint(p.danger, 6), borderColor: tint(p.danger, 25) }]}>
          <T w={800} size={14} c={p.danger}>Delete course</T>
          <T c={p.muted} size={12.5} style={{ lineHeight: 17 }}>Removes its timetable, attendance records, tasks and files from this phone. This can't be undone.</T>
          <Tap onPress={del} accessibilityRole="button" style={[styles.del, { borderColor: p.danger, backgroundColor: delArmed ? p.danger : 'transparent' }]}>
            <T w={700} size={14} c={delArmed ? '#fff' : p.danger}>{delArmed ? 'Tap again to delete for good' : 'Delete course'}</T>
          </Tap>
        </View>
      </ScrollView>

      <Sheet
        visible={!!editor}
        onClose={() => setEditor(null)}
        title={editor?.mode === 'edit' ? 'Edit weekly slot' : 'Add weekly slot'}
        text="Pick the day and time in 5-minute steps. Past attendance on changed slots is preserved."
        buttons={[
          { label: 'Cancel', onPress: () => setEditor(null), tone: 'plain' },
          { label: editor?.mode === 'edit' ? 'Update slot' : 'Add slot', onPress: commitSlot, tone: 'primary' },
        ]}
      >
        {editor ? (
          <View style={{ gap: 16, paddingHorizontal: 4, paddingVertical: 6 }}>
            {d.parts.length > 1 ? (
              <View style={{ gap: 6 }}>
                <T w={700} c={p.muted} size={12}>Part</T>
                <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                  {d.parts.map((part) => {
                    const selected = editor.slot.part === part;
                    const st = partStyle(part, selected);
                    return (
                      <Tap
                        key={part}
                        onPress={() => {
                          setEditor((curr) => {
                            if (!curr) return curr;
                            const nextEnd = curr.mode === 'add'
                              ? fromMinutes(minutesOf(curr.slot.startTime) + DURATION[part])
                              : curr.slot.endTime;
                            return { ...curr, slot: { ...curr.slot, part, endTime: nextEnd } };
                          });
                        }}
                        accessibilityRole="radio"
                        accessibilityState={{ selected }}
                        style={[styles.partChip, { backgroundColor: st.bg, borderColor: st.border }]}
                      >
                        <T w={700} size={13} c={st.fg}>{TYPE_LABEL[part]}</T>
                      </Tap>
                    );
                  })}
                </View>
              </View>
            ) : null}

            <View style={{ gap: 6 }}>
              <T w={700} c={p.muted} size={12}>Weekday</T>
              <View style={{ flexDirection: 'row', gap: 6 }}>
                {WEEKDAYS.map((day) => {
                  const selected = editor.slot.dayOfWeek === day;
                  return (
                    <Tap
                      key={day}
                      onPress={() => setEditor((curr) => (curr ? { ...curr, slot: { ...curr.slot, dayOfWeek: day } } : curr))}
                      accessibilityRole="radio"
                      accessibilityState={{ selected }}
                      style={[styles.dayChip, { backgroundColor: selected ? p.primary : p.surface }]}
                    >
                      <T w={700} size={12} c={selected ? '#fff' : p.text}>{WEEKDAY_SHORT[day]}</T>
                    </Tap>
                  );
                })}
              </View>
            </View>

            {(['startTime', 'endTime'] as const).map((which) => {
              const label = which === 'startTime' ? 'Start time' : 'End time';
              const value = editor.slot[which];
              const adjust = (delta: number) =>
                setEditor((curr) => (curr ? { ...curr, slot: { ...curr.slot, [which]: stepTime(curr.slot[which], delta) } } : curr));
              return (
                <View key={which} style={{ gap: 6 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <T w={700} c={p.muted} size={12}>{label}</T>
                    <T w={800} size={15}>{clock(value)}</T>
                  </View>
                  <View style={{ flexDirection: 'row', gap: 6 }}>
                    {[-30, -5, 5, 30].map((delta) => (
                      <Tap
                        key={delta}
                        onPress={() => adjust(delta)}
                        accessibilityRole="button"
                        accessibilityLabel={`${label} ${delta > 0 ? '+' : ''}${delta} minutes`}
                        style={[styles.stepBtn, { backgroundColor: p.surface }]}
                      >
                        <T w={700} size={12.5} c={p.text}>{`${delta > 0 ? '+' : ''}${delta}m`}</T>
                      </Tap>
                    ))}
                  </View>
                </View>
              );
            })}

            <View style={{ gap: 6 }}>
              <T w={700} c={p.muted} size={12}>Quick duration</T>
              <View style={{ flexDirection: 'row', gap: 6 }}>
                {DURATION_PRESETS.map((preset) => (
                  <Tap
                    key={preset.label}
                    onPress={() =>
                      setEditor((curr) =>
                        curr
                          ? { ...curr, slot: { ...curr.slot, endTime: fromMinutes(minutesOf(curr.slot.startTime) + preset.mins) } }
                          : curr,
                      )
                    }
                    accessibilityRole="button"
                    style={[styles.stepBtn, { backgroundColor: p.surface }]}
                  >
                    <T w={700} size={12.5} c={p.text}>{preset.label}</T>
                  </Tap>
                ))}
              </View>
            </View>

            {editorError ? <ErrorText>{editorError}</ErrorText> : null}
          </View>
        ) : null}
      </Sheet>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  top: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 20, paddingBottom: 10 },
  save: { paddingVertical: 10, paddingHorizontal: 18, borderRadius: 12 },
  card: { padding: 14, borderRadius: 20, borderWidth: 1, gap: 14 },
  chips: { flexDirection: 'row', gap: 6 },
  chip: { flex: 1, height: 42, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  partChip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 7, paddingHorizontal: 13, borderRadius: 999, borderWidth: 1 },
  slotRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 10, gap: 8 },
  slotLeft: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 },
  partBadge: { paddingVertical: 3, paddingHorizontal: 8, borderRadius: 999 },
  slotActions: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  iconBtn: { width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  clashBox: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 14, borderWidth: 1 },
  addSlotBtn: { height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  dayChip: { flex: 1, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  stepBtn: { flex: 1, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  input: { height: 46, borderRadius: 12, borderWidth: 1.5, paddingHorizontal: 12, fontSize: 15 },
  del: { height: 46, borderRadius: 14, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
});
