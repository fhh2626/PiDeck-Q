#pragma once

#include <QCoreApplication>

/** Only a directly launched fixture may shorten its own deadline. Environment
 * overrides would also affect unrelated backends descended from the same shell. */
inline int fixtureDeadline(const QString &prefix, int normalMs, int minimumMs)
{
    static const QString option = QCoreApplication::arguments().value(1);
    if (!option.startsWith(prefix)) return normalMs;
    const int requested = option.sliced(prefix.size()).toInt();
    return requested >= minimumMs && requested < normalMs ? requested : normalMs;
}
